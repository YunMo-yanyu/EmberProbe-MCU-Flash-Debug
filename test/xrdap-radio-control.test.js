"use strict";

const assert = require("node:assert/strict");
const { RadioUsb, requestPort } = require("../src/services/xrdapRadioUsb");
const { ROLE, snapshot, changeRoute } = require("../src/services/xrdapRadioProtocol");
const { XrDapRadioManager } = require("../src/services/xrdapRadioManager");
const { scenario } = require("./helpers/scenario");

const A = "XR-DAP-A";
const B = "XR-DAP-B";
const UID = "01234567890123456789ABCD";
const device = (serial) => ({ id: serial, serial, family: "cmsis-dap", vid: "1d50", pid: "6199" });
const connection = (serial) => ({
    deviceId: serial,
    selectionIdentity: { kind: "usb", serial },
    inventory: { devices: [device(serial)] },
    target: "target/stm32h7x.cfg"
});

function probe(mode = ROLE.HOST) {
    const state = { slot: 0, mode, bound: 3, requests: [], status: 0, phase: null };
    const uid = (i) => Buffer.alloc(12, i + 1);
    state.reply = async (b) => {
        const [op, argument] = b;
        state.requests.push([...b]);
        state.phase?.(op, argument);
        const { slot, mode, bound } = state;
        if (op === 0x13) {
            const out = Buffer.alloc(24);
            out.set([op, 0, mode, 0, Number(Boolean(bound & (1 << slot))), 0, mode === ROLE.HOST ? 1 : 0]);
            if (out[4]) {
                out.writeUInt32LE(slot + 1, 8);
                uid(slot).copy(out, 12);
            }
            return out;
        }
        if (op === 0x21 && argument === undefined) {
            const out = Buffer.alloc(14);
            out.set([op, 0, 8, slot, bound, 0]);
            return out;
        }
        if (op === 0x21) {
            const out = Buffer.alloc(39);
            out.set([op, 0, argument, 1, Number(slot === argument)]);
            out.writeUInt32LE(argument + 1, 7);
            uid(argument).copy(out, 11);
            return out;
        }
        if (op === 0x22 && !state.status) {
            state.slot = argument;
            return Buffer.from([op, 0, state.slot, 1]);
        }
        if (op === 0x14 && !state.status) state.mode = argument;
        return Buffer.from([op, state.status]);
    };
    return state;
}

async function main() {
    await scenario("USB transfer routes one acknowledged OUT to its own answer", async () => {
        const calls = [];
        const exchange = requestPort(async (type, command, data) => {
            calls.push([type, command]);
            return type === 0x41 ? data : Buffer.from([0x13, 0]);
        });
        assert.deepEqual(await exchange(Buffer.from([0x13])), Buffer.from([0x13, 0]));
        assert.deepEqual(calls, [
            [0x41, 1],
            [0xc1, 2]
        ]);
    });

    await scenario("An ambiguous OUT stall never consumes another client's response", async () => {
        const exchange = requestPort(async (type) => {
            assert.equal(type, 0x41);
            throw Object.assign(new Error("pipe"), { usbStatus: -9 });
        });
        await assert.rejects(exchange(Buffer.from([0x13])), { code: "XRDAP_RADIO_STALL" });
    });

    await scenario("Serialize whole EP0 sequences, not just transfers", async () => {
        const trace = [];
        const usb = new RadioUsb(() => ({
            open: async (serial) => ({
                request: async (n) => {
                    trace.push([serial, n]);
                },
                close() {}
            })
        }));
        await Promise.all([
            usb.run(A, async (r) => {
                await r(1);
                await r(2);
            }),
            usb.run(A, (r) => r(3)),
            usb.run(B, (r) => r(4))
        ]);
        assert.deepEqual(trace, [
            [A, 1],
            [A, 2],
            [A, 3],
            [B, 4]
        ]);
        usb.dispose();
    });

    await scenario("Hardware switch uses the active slot identity; software verifies physical readback", async () => {
        const p = probe();
        const a = await snapshot(p.reply, true);
        p.slot = 1;
        const b = await snapshot(p.reply);
        assert.notEqual(a.key, b.key);
        assert.equal(b.slot, 1);
        assert.notEqual(a.peer, b.peer);
        await assert.rejects(changeRoute(p.reply, a, { mode: ROLE.HOST, ...a.peers[0] }), {
            code: "XRDAP_RADIO_CHANGED"
        });
        const switched = await changeRoute(p.reply, b, { mode: ROLE.HOST, ...a.peers[0] });
        assert.equal(p.slot, 0);
        assert.equal(switched.peer, a.peer);
        assert.deepEqual(
            p.requests.filter((q) => q[0] === 0x22),
            [[0x22, 0]]
        );
    });

    await scenario("Refuse mixed mode snapshots and control-busy replies", async () => {
        const p = probe();
        p.phase = (op, arg) => {
            if (op === 0x21 && arg === undefined) p.mode = ROLE.LOCAL;
        };
        await assert.rejects(snapshot(p.reply), { code: "XRDAP_RADIO_CHANGED" });
        p.phase = null;
        const now = await snapshot(p.reply, true);
        p.status = 5;
        await assert.rejects(changeRoute(p.reply, now, { mode: ROLE.HOST, ...now.peers[1] }), {
            code: "XRDAP_RADIO_BUSY"
        });
    });

    function setup() {
        const a = probe();
        const b = probe(ROLE.LOCAL);
        const queue = [];
        const calls = [];
        const sampling = {
            session: null,
            intent: true,
            _startGeneration: 1,
            intervalMs: 10,
            stop(options) {
                calls.push(["stop", options]);
                sampling.session = null;
                sampling.intent = !!options.preserveIntent;
                sampling._startGeneration++;
            },
            async start(_items, _interval, why) {
                calls.push(["start", why]);
            }
        };
        let acquired = false;
        const host = {
            _sampling: sampling,
            _elfService: { cache: { elf: { sha256: "elf-a" } } },
            _debugBridge: { hasAnySession: false },
            debugLaunch: { starting: false },
            _connectedProbes: { scan: async () => ({ devices: [device(A), device(B)] }) },
            _probeConnectionService: { markStale: () => calls.push(["stale"]) },
            _probeCoordinator: {
                assertAvailable() {},
                anyActive: () => acquired,
                waitForIdleRelease: async () => {},
                acquire() {
                    acquired = true;
                    return {
                        release: () => {
                            acquired = false;
                        }
                    };
                }
            }
        };
        const manager = new XrDapRadioManager(
            host,
            {
                workspace: { isTrusted: true },
                window: {
                    showQuickPick: async () => queue.shift(),
                    showErrorMessage: async (text) => calls.push(["error", text]),
                    showInformationMessage: async (text) => calls.push(["info", text])
                }
            },
            {
                usb: { run: async (serial, run) => run((serial === A ? a : b).reply), dispose() {} },
                clock: { schedule: () => 1, cancel() {} }
            }
        );
        function bind(route) {
            const session = { xrdapRadioVerified: true };
            sampling.session = session;
            manager.watched = { session, route, target: connection(A).target, elf: manager.elf() };
            manager.noteRoute(route);
            return session;
        }
        return { manager, a, b, calls, queue, sampling, bind };
    }

    await scenario(
        "Default follows a button change without requiring a pin; mutation cannot fall through",
        async () => {
            const { manager, a } = setup();
            const first = await manager.prepare(connection(A), true);
            assert.equal(first.slot, 0);
            a.slot = 1;
            assert.equal((await manager.prepare(connection(A), true)).slot, 1);
            await assert.rejects(manager.prepare(connection(A), false), { code: "XRDAP_RADIO_MUTATION" });
            a.mode = ROLE.LOCAL;
            await assert.rejects(manager.prepare(connection(A), false), { code: "XRDAP_RADIO_MUTATION" });
            manager.pin = { serial: A, key: first.key };
            await assert.rejects(manager.prepare(connection(A), true), { code: "XRDAP_RADIO_PIN_CHANGED" });
            manager.dispose();
        }
    );

    await scenario("Cancelled second-host chooser and selecting active slot do not stop the watched host", async () => {
        const { manager, calls, queue, bind } = setup();
        const route = await manager.read(A, true);
        bind(route);
        queue.push(B, undefined);
        await manager.choose();
        await manager.poll();
        await manager.select(route, { mode: ROLE.HOST, ...route.peers[0] });
        assert.equal(calls.length, 0);
        manager.dispose();
    });

    await scenario(
        "Software switches hardware, invalidates old session, then resumes only a verified compatible target",
        async () => {
            const { manager, a, calls, bind } = setup();
            const current = await manager.read(A, true);
            const old = bind(current);
            const peer = current.peers[1];
            manager.compatible.set(
                manager.compatibilityKey({ ...current, key: `2:1:${peer.peer}:0` }, connection(A).target),
                { uid: UID }
            );
            await manager.select(current, { mode: ROLE.HOST, ...peer });
            assert.equal(a.slot, 1);
            assert.equal(old.xrdapRadioVerified, false);
            assert.deepEqual(
                calls.map((call) => call[0]),
                ["stale", "stop", "start"]
            );
            manager.dispose();
        }
    );

    await scenario(
        "External hardware switch keeps new target visible but does not reuse an unverified ELF",
        async () => {
            const { manager, a, calls, bind } = setup();
            bind(await manager.read(A));
            a.slot = 1;
            await manager.poll();
            assert.equal(manager.current.slot, 1);
            assert.equal(
                calls.find((call) => call[0] === "start"),
                undefined
            );
            assert.equal(calls.at(-1)[0], "info");
            manager.dispose();
        }
    );
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});

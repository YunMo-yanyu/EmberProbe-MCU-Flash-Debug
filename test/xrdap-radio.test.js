"use strict";
const assert = require("node:assert/strict");
const { scenario } = require("./helpers/scenario");
const { checkRoute, chooseTarget, parseRoute } = require("../src/services/xrdapRadio");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { XrDapSamplingSession } = require("../src/xrdapSession");

const serial = "XRobot-XRDAP-ABCDEF123456";
const connection = { selectionIdentity: { kind: "usb", family: "cmsis-dap", serial } };
const host = "route HOST 2 0\npeer 2 0123456789AB 01234567\n";
const local = "route LOCAL 2 0\npeer 2 0123456789AB 01234567\n";

async function main() {
    await scenario("recover only the same pinned USB radio peer and MCU after a failed SUB_READ", async () => {
        const { FakeClock } = require("./helpers/fake-clock");
        const { fakeXrDap } = require("./helpers/fake-xrdap");
        const { uidBaseForTarget } = require("../src/chip/rules");
        for (const mode of [
            "ok",
            "stop",
            "uid",
            "route",
            "local",
            "retry",
            "long",
            "offline",
            "slowResume",
            "slowChanged",
            "lateRoute",
            "stopWaiting",
            "other",
            "close",
            "burst",
            "clock",
            "abort",
            "wrongOpcode",
            "startFF",
            "readFF",
            "badProtocol",
            "clockChanged",
            "fallback",
            "fallbackOk",
            "pauseChanged",
            "pause"
        ]) {
            const clock = new FakeClock(),
                hw = fakeXrDap(),
                errors = [],
                gaps = [],
                times = [];
            const target = "stm32h7x.cfg",
                uid = uidBaseForTarget(target);
            hw.word(uid, 123);
            const poll = hw.probe.subPoll;
            let count = 0,
                checks = 0;
            hw.probe.subPoll = async () => {
                if (count++ === 0 || mode === "burst")
                    throw Object.assign(new Error("SUB_READ"), {
                        code: "XRDAP_STATUS",
                        command: 0x85,
                        status: mode === "other" ? 2 : 255
                    });
                return poll();
            };
            if (mode === "close")
                hw.probe.close = async () => {
                    throw Error("busy");
                };
            if (mode === "fallback" || mode === "fallbackOk") {
                const start = hw.probe.subStart;
                let attempts = 0;
                hw.probe.subStart = async (...args) => {
                    if (++attempts === 2) {
                        if (mode === "fallback") hw.word(uid, 456);
                        throw Object.assign(Error("no target"), { code: "XRDAP_STATUS", command: 0x83, status: 4 });
                    }
                    return start(...args);
                };
            }
            const session = new XrDapSamplingSession(
                {
                    native: hw.probe,
                    clockHz: 10000000,
                    clock,
                    spec: "usb:" + serial,
                    target,
                    xrdapMemoryAp: 0,
                    selectionIdentity: {
                        ...connection.selectionIdentity,
                        remoteIdentity: mode === "local" ? "LOCAL" : "HOST/2/0123456789AB/01234567"
                    },
                    radioRun: async (args) => {
                        assert.deepEqual(args, ["radio", "route", "-p", "usb:" + serial]);
                        checks++;
                        times.push(clock.monotonicMs());
                        if (
                            ["long", "offline", "slowResume", "slowChanged", "lateRoute", "stopWaiting"].includes(mode)
                        ) {
                            hw.probe.connectSwd = async () => {
                                if (mode === "slowResume" && checks === 7) return;
                                if (mode === "long" && checks === 6) return;
                                throw Object.assign(Error("offline"), {
                                    code: "XRDAP_STATUS",
                                    command: 0x80,
                                    status: 255
                                });
                            };
                            if (mode === "slowChanged" && checks === 7) return local;
                            if (mode === "lateRoute" && checks === 4) return local;
                        }
                        if (["startFF", "readFF"].includes(mode) && checks === 1) {
                            const op = mode === "startFF" ? "subStart" : "readStatic";
                            const original = hw.probe[op];
                            hw.probe[op] = async () => {
                                hw.probe[op] = original;
                                throw Object.assign(Error("offline"), {
                                    code: "XRDAP_STATUS",
                                    status: 255,
                                    command: mode === "startFF" ? 0x83 : 0x81
                                });
                            };
                        }
                        if (["abort", "wrongOpcode"].includes(mode)) {
                            hw.probe.connectSwd = async () => {
                                if (checks === 1)
                                    throw Object.assign(
                                        Error(
                                            mode === "abort"
                                                ? "DAP_WriteABORT 失败：08 FF"
                                                : "DAP_SWJ_Clock failed: 08 FF"
                                        ),
                                        { code: "XRDAP_PROTOCOL" }
                                    );
                            };
                        }
                        if (["clock", "badProtocol", "clockChanged"].includes(mode)) {
                            if (checks === 2 && mode === "clockChanged") return local;
                            hw.probe.connectSwd = async () => {
                                if (checks === 1)
                                    throw Object.assign(
                                        Error("DAP_SWJ_Clock 失败：11 " + (mode === "badProtocol" ? "FE" : "FF")),
                                        { code: "XRDAP_PROTOCOL" }
                                    );
                            };
                        }
                        if (mode === "uid") hw.word(uid, 456);
                        if (mode === "retry" && checks === 1)
                            hw.probe.connectSwd = async () => {
                                throw Object.assign(Error("timeout"), { code: "XRDAP_TIMEOUT" });
                            };
                        if (mode === "retry" && checks === 2) hw.probe.connectSwd = async () => {};
                        return mode === "route" ? local : host;
                    }
                },
                { onDisconnect: (e) => errors.push(e), onSampleGap: (g) => gaps.push(g) }
            );
            session.setSamplingPlan({ graphItems: [{ name: "a", address: 0x20000000, size: 4 }], graphIntervalMs: 2 });
            session.setSamplingEnabled(true);
            await session.start();
            await clock.advance(10);
            if (mode === "pause" || mode === "pauseChanged") {
                session.setSamplingEnabled(false);
                await clock.advance(3200);
                assert.equal(errors.length, 0);
                assert.equal(session.connectionFailed, false);
                assert.equal(checks, 0);
                if (mode === "pauseChanged") hw.word(uid, 456);
                assert(!session.canWrite);
                session.setSamplingEnabled(true);
            }
            if (mode === "stop") {
                assert(!session.canWrite);
                await session.stop();
            }
            if (["long", "offline", "slowResume", "slowChanged", "lateRoute", "stopWaiting"].includes(mode)) {
                await clock.advance(9000);
                assert.equal(checks, 3);
                assert.equal(errors.length, 0);
                assert(!session.canWrite);
                if (mode === "stopWaiting") await session.stop();
                await clock.advance(43000);
                assert.equal(checks, mode === "stopWaiting" ? 3 : mode === "lateRoute" ? 4 : 6, mode);
                for (let i = 3; i < times.length; i++) assert(times[i] - times[i - 3] >= 30000);
                assert.equal(gaps.length, mode === "long" ? 1 : 0);
                assert.equal(errors.length, mode === "lateRoute" ? 1 : 0);
                if (["slowResume", "slowChanged", "offline"].includes(mode)) {
                    assert(!session.canWrite);
                    await clock.advance(30000);
                    assert.equal(checks, 7);
                    assert(times[6] - times[5] >= 30000);
                    assert.equal(gaps.length, mode === "slowResume" ? 1 : 0);
                    assert.equal(errors.length, mode === "slowChanged" ? 1 : 0);
                    if (mode === "offline") {
                        await session.stop();
                        await clock.advance(60000);
                        assert.equal(checks, 7);
                    }
                }
                assert.equal(hw.writeBatches.length, 0);
                await session.stop({ discardPending: true });
                continue;
            }
            await clock.advance(3500);
            if (mode === "burst") {
                assert.equal(checks, 3);
                assert.equal(errors.length, 0);
                assert(!session.canWrite);
                await clock.advance(27500);
                assert.equal(checks, 4);
                assert(times[3] - times[0] >= 30000);
            }
            const successes =
                mode === "burst"
                    ? 4
                    : ["ok", "retry", "pause", "fallbackOk", "clock", "abort", "startFF", "readFF"].includes(mode)
                      ? 1
                      : 0;
            if (mode === "fallback") {
                assert(!session.canWrite);
                assert.match(errors[0].message, /UID/);
                assert.equal(hw.calls.filter(([name]) => name === "connect").length, 3);
            }
            assert.equal(gaps.length, successes, mode);
            assert.equal(hw.subscriptions.length, successes + 1, mode);
            assert.equal(
                errors.length,
                ["ok", "retry", "stop", "pause", "fallbackOk", "burst", "clock", "abort", "startFF", "readFF"].includes(
                    mode
                )
                    ? 0
                    : 1,
                mode
            );
            assert.equal(
                checks,
                ["retry", "clock", "clockChanged", "abort", "startFF", "readFF"].includes(mode)
                    ? 2
                    : mode === "burst"
                      ? 4
                      : ["stop", "close", "other", "local"].includes(mode)
                        ? 0
                        : 1,
                mode
            );
            assert.equal(hw.writeBatches.length, 0);
            await session.stop({ discardPending: true });
        }
    });
    await scenario("pin and verify exact peer including link ID", async () => {
        let pin;
        const state = {
            get: () => pin,
            update: (_key, value) => {
                pin = value;
            }
        };
        const coordinator = new ProbeCoordinator();
        let changed = 0,
            editable = true;
        const provider = {
            _probeCoordinator: coordinator,
            _assertConnectionEditable() {
                if (!editable) throw Error("busy");
            },
            _probeConnectionService: {
                invalidateRadioTargets() {
                    changed++;
                }
            },
            connectionConfigurationChanged() {}
        };

        const vscode = {
            workspace: { isTrusted: true },
            window: {
                showQuickPick: (choices) => (choices.length === 1 ? choices[0] : choices[1]),
                showWarningMessage: () => "保存",
                showInformationMessage: () => {}
            }
        };
        const calls = [];
        const run = async (args) => {
            calls.push(args);
            if (args[0] === "list") return "USB -p usb:" + serial;
            return args.includes("host") ? host : local;
        };
        assert.equal((await checkRoute(state, connection, run)).target, "LOCAL");
        await assert.rejects(
            checkRoute(state, connection, async () => host),
            { code: "XRDAP_TARGET_REQUIRED" }
        );
        await assert.rejects(
            checkRoute(state, connection, async () => local.replace("LOCAL", "AUTO")),
            { code: "XRDAP_TARGET_REQUIRED" }
        );
        const auto = async (args) => (args.includes("local") ? "route LOCAL 0 0" : "route AUTO 0 0");
        assert.equal((await checkRoute(state, connection, auto)).target, "LOCAL");
        const readOnly = async (args) => {
            assert.equal(args.length, 4);
            return auto(args);
        };
        await assert.rejects(checkRoute(state, connection, readOnly, "LOCAL"), { code: "XRDAP_TARGET_REQUIRED" });
        await chooseTarget(vscode, state, provider, run);
        assert.equal(changed, 1);
        editable = false;
        await assert.rejects(chooseTarget(vscode, state, provider, run), /busy/);
        editable = true;
        assert.equal(coordinator.anyActive(), false);
        assert.deepEqual(calls.at(-1), [
            "radio",
            "route",
            "-p",
            "usb:" + serial,
            "host",
            "--slot",
            "2",
            "--mac",
            "0123456789AB",
            "--link",
            "01234567"
        ]);
        assert.equal((await checkRoute(state, connection, async () => host)).limited, true);
        assert.equal((await checkRoute(state, connection, async () => host, pin.target)).target, pin.target);
        for (const changed of [
            local,
            host.replace("01234567\n", "11111111\n"),
            host.replace("0123456789AB", "0123456789AC"),
            host.replaceAll(" 2 ", " 3 ")
        ])
            await assert.rejects(
                checkRoute(state, connection, async () => changed, pin.target),
                { code: "XRDAP_TARGET_REQUIRED" }
            );
        await assert.rejects(
            checkRoute(state, connection, async () => local, "LOCAL"),
            { code: "XRDAP_TARGET_REQUIRED" }
        );
        for (const response of [
            local,
            host.replace("HOST", "AUTO"),
            host.replace("01234567\n", "11234567\n"),
            host.replace("AB ", "AC "),
            host.replace("HOST 2", "HOST 1")
        ])
            await assert.rejects(checkRoute(state, connection, async () => response));
        await assert.rejects(
            checkRoute(state, { selectionIdentity: { ...connection.selectionIdentity, serial: "other" } }, run)
        );
        pin.target = "LOCAL";
        assert.equal(await checkRoute(state, connection, async () => local), pin);
        await assert.rejects(
            chooseTarget(vscode, state, provider, async () => {
                throw new Error("unavailable");
            })
        );
        assert.equal(coordinator.anyActive(), false);
    });
    scenario("reject pairing, duplicate slots and invalid responses", () => {
        for (const bad of [
            "",
            host.replace("2 0\n", "2 1\n"),
            host + "peer 2 AABBCCDDEEFF 12345678",
            host.replace("peer 2", "peer 8")
        ])
            assert.throws(() => parseRoute(bad));
    });
    scenario("wireless profile bounds unlimited and high-rate plans only when selected", () => {
        for (const [limited, unlimited, ms, period] of [
            [true, true, 1, 10000],
            [true, false, 1, 10000],
            [true, false, 50, 50000],
            [false, true, 1, 200]
        ]) {
            const session = new XrDapSamplingSession({ native: {}, xrdapRadioLimited: limited, xrdapMemoryAp: 0 });
            session.setSamplingPlan({
                graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
                graphIntervalMs: ms,
                unlimited
            });
            assert.equal(session._compiled.periodUs, period);
        }
    });
}

main()
    .then(() => console.log("XR-DAP radio tests passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });

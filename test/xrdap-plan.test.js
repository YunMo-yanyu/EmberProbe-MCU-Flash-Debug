"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadModule } = require("./helpers/load-module");
const { compileXrDapPlan, isXrDapProbeCandidate } = require("../src/xrdapPlan");
const elfSymbols = require("../src/elfSymbols");
const { buildActiveReadPlan } = require("../src/services/liveWatchService");
const {
    prepareXrDapConnection,
    selectXrDapSessionConfig,
    canKeepXrDapSession,
    canUpgradeToXrDapSession,
    deliverRawSampleFrames
} = loadModule("src/xrdapControllerHelper.js", {
    "./xrdapNative": { getXrDapNative: () => ({ available: true }) }
});
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { writeConnectionIdentity } = require("../src/writeAuthorization");
const { resolveProbeConnection, canRememberWrite } = require("../src/hardware/probeConnection");

scenario("compileXrDapPlan accepts aligned 1/2/4/8B static scalars and computes periodUs", () => {
    const plan = compileXrDapPlan({
        graphItems: [
            { name: "speed", address: 0x20000000, size: 4 },
            { name: "mode", address: 0x20000004, size: 1 },
            { name: "total64", address: 0x2000000c, size: 8 }
        ],
        sidebarItems: [
            { name: "speed", address: 0x20000000, size: 4 },
            { name: "flag", address: 0x20000006, size: 2 }
        ],
        ramSectionRanges: [{ start: 0x20000000, end: 0x20010000 }],
        frequencyHz: 1000,
        memoryAp: 1,
        unlimited: false
    });
    assert.strictEqual(plan.supported, true);
    assert.strictEqual(plan.items.length, 4);
    assert.strictEqual(plan.periodUs, 1000);
    assert.strictEqual(plan.unlimitedActive, false);
    assert.deepStrictEqual(plan.graphNames, ["speed", "mode", "total64"]);
    assert.deepStrictEqual(plan.sidebarNames, ["speed", "flag"]);
    assert.ok(plan.items.every((item) => item.ap === 1));
    assert.deepStrictEqual(
        plan.items.map(({ name, div }) => [name, div]),
        [
            ["speed", 1],
            ["mode", 1],
            ["flag", 50],
            ["total64", 1]
        ]
    );

    const unlimited = compileXrDapPlan({
        memoryAp: 0,
        graphItems: [{ name: "speed", address: 0x20000000, size: 4 }],
        unlimited: true,
        sidebarItems: [{ name: "flag", address: 0x20000004, size: 1 }],
        unlimitedPeriodUs: 200
    });
    assert.strictEqual(unlimited.supported, true);
    assert.strictEqual(unlimited.periodUs, 200);
    assert.strictEqual(unlimited.unlimitedActive, true);
    assert.strictEqual(unlimited.items.find((item) => item.name === "flag").div, 250);

    const sidebarOnly = compileXrDapPlan({
        memoryAp: 0,
        sidebarItems: [{ name: "flag", address: 0x20000006, size: 2 }],
        unlimited: true
    });
    assert.strictEqual(sidebarOnly.supported, true);
    assert.strictEqual(sidebarOnly.periodUs, 50000);
    assert.strictEqual(sidebarOnly.items[0].div, 1);
    assert.strictEqual(sidebarOnly.unlimitedActive, false);

    const hundredKhz = compileXrDapPlan({
        memoryAp: 0,
        graphItems: [{ name: "speed", address: 0x20000000, size: 4 }],
        frequencyHz: 100000,
        unlimited: false
    });
    assert.strictEqual(hundredKhz.supported, true);
    assert.strictEqual(hundredKhz.periodUs, 10);
    const graphItems = [{ name: "speed", address: 0x20000000, size: 4 }];
    assert.strictEqual(compileXrDapPlan({ graphItems, memoryAp: 0, frequencyHz: 20 }).periodUs, 50000);
    assert.strictEqual(compileXrDapPlan({ graphItems, memoryAp: 0, frequencyHz: 19.9 }).periodUs, 50251);
    assert.strictEqual(compileXrDapPlan({ graphItems, memoryAp: 0, frequencyHz: 0.1 }).periodUs, 10_000_000);
    assert.strictEqual(compileXrDapPlan({ graphItems }).reason, "unknown_memory_ap");
});

scenario("compileXrDapPlan rejects unsupported sizes, alignment and ranges", () => {
    assert.deepStrictEqual(compileXrDapPlan({}), { supported: false, reason: "empty_plan" });
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "s", address: 0x20000000, size: 0, isComposite: true }] }).reason,
        "unsupported_size"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "d", address: 0x20000000, size: 16 }] }).reason,
        "unsupported_size"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "d2", address: 0x20000002, size: 8 }] }).reason,
        "unaligned_address"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "d3", address: 0xfffffffc, size: 8 }] }).reason,
        "invalid_address"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "u", address: 0x20000002, size: 4 }] }).reason,
        "unaligned_address"
    );
    assert.strictEqual(
        compileXrDapPlan({
            graphItems: [{ name: "periph", address: 0x40000000, size: 4 }],
            ramSectionRanges: [{ start: 0x20000000, end: 0x20010000 }]
        }).reason,
        "outside_ram_sections"
    );
});

scenario("Static composite ranges use aligned reads at their logical variable's cadence", () => {
    const base = 0x20000000;
    const records = {
        name: "records",
        address: base,
        size: 16,
        isComposite: true,
        compositeLayout: {
            kind: "array",
            totalElements: 2,
            elementType: {
                kind: "class",
                byteSize: 8,
                compositeLayout: {
                    kind: "class",
                    members: [
                        { name: "x", offset: 0, byteSize: 4, watchType: "u32" },
                        { name: "y", offset: 4, byteSize: 4, watchType: "u32" }
                    ]
                }
            }
        }
    };
    const graphItems = buildActiveReadPlan([[records]], elfSymbols);
    assert.deepStrictEqual(graphItems, [{ name: "records", address: base, size: 16, isComposite: true }]);
    const packed = { name: "packed", address: base + 33, size: 16, isComposite: true };
    const plan = compileXrDapPlan({
        graphItems,
        sidebarItems: [packed, ...graphItems],
        memoryAp: 1,
        frequencyHz: 1000,
        ramSectionRanges: [{ start: base, end: base + 49 }]
    });
    assert.strictEqual(plan.supported, true);
    assert.deepStrictEqual(plan.graphNames, ["records"]);
    assert.deepStrictEqual(plan.sidebarNames, ["packed", "records"]);
    assert.deepStrictEqual(
        plan.items.map(({ addr, size, div }) => [addr - base, size, div]),
        [
            [0, 8, 1],
            [8, 8, 1],
            [33, 1, 50],
            [34, 2, 50],
            [36, 8, 50],
            [44, 4, 50],
            [48, 1, 50]
        ]
    );
    assert.ok(plan.items.every(({ ap, phase, id }, index) => ap === 1 && phase === 0 && id === index));
    assert.deepStrictEqual(
        plan.reads.map(({ name, offset, first, end }) => [name, offset, first, end]),
        [
            ["records", 0, 0, 2],
            ["packed", 0, 2, 7]
        ]
    );
    assert.strictEqual(
        compileXrDapPlan({
            graphItems: [packed],
            memoryAp: 1,
            ramSectionRanges: [{ start: base, end: base + 48 }]
        }).reason,
        "outside_ram_sections"
    );
});

scenario("The subscription limit counts native reads across scalars and composites", () => {
    const large = { name: "large", address: 0x20000000, size: 256, isComposite: true };
    const scalar = { name: "scalar", address: 0x20000108, size: 4 };
    const full = compileXrDapPlan({ graphItems: [large], memoryAp: 0 });
    assert.strictEqual(full.supported, true);
    assert.strictEqual(full.items.length, 32);
    assert.strictEqual(full.items.at(-1).id, 31);
    const tooLarge = { ...large, size: 257 };
    const hostOnly = compileXrDapPlan({ graphItems: [tooLarge], memoryAp: 0 });
    assert.deepStrictEqual(hostOnly.items, []);
    assert.deepStrictEqual(hostOnly.hostItems, [tooLarge]);
    const fullWithOverflow = compileXrDapPlan({ graphItems: [large], sidebarItems: [scalar], memoryAp: 0 });
    assert.strictEqual(fullWithOverflow.items.length, 32);
    assert.deepStrictEqual(fullWithOverflow.hostItems, [scalar]);
    const mixed = compileXrDapPlan({ graphItems: [{ ...large, size: 248 }], sidebarItems: [scalar], memoryAp: 0 });
    assert.strictEqual(mixed.supported, true);
    assert.strictEqual(mixed.items.length, 32);
});

scenario("Overlapping aliases share chunks while slow chart and sidebar keep their own rate", () => {
    const base = 0x20000000;
    const full = { name: "record", address: base, size: 256, isComposite: true };
    const member = { name: "record.first", address: base, size: 4 };
    const bitfield = { name: "record.bits", address: base + 3, size: 3, bitSize: 10 };
    const plan = compileXrDapPlan({
        graphItems: [member, bitfield],
        sidebarItems: [full, member],
        frequencyHz: 19.9,
        memoryAp: 1
    });
    assert.strictEqual(plan.items.length, 32);
    assert.deepStrictEqual(plan.hostItems, []);
    const first = plan.reads.find((item) => item.name === member.name);
    const bits = plan.reads.find((item) => item.name === bitfield.name);
    assert.strictEqual(first.first, 0);
    assert.strictEqual(bits.first, 0);
    assert.strictEqual(bits.offset, 3);
    assert.strictEqual(plan.items[0].div, 1);
    assert.ok(Math.abs(1e6 / (plan.periodUs * first.graphDiv) - 19.9) < 0.05);
    assert.ok(Math.abs(1e6 / (plan.periodUs * first.sidebarDiv) - 20) < 0.05);
});

scenario("The bundled AP query is reused until the target script changes", async () => {
    let stamp = 1;
    let queries = 0;
    const dependency = loadModule("src/xrdapControllerHelper.js", {
        "./xrdapNative": { getXrDapNative: () => ({ available: true }) },
        "./openocdScripts": {
            resolveOpenOcdLaunch: () => ({
                executable: "/packed/bin/openocd",
                probePath: "/interface.cfg",
                targetPath: "/target.cfg"
            }),
            buildOpenOcdConfigArgs: () => []
        },
        fs: { statSync: (file) => ({ mtimeMs: file === "/target.cfg" ? stamp : 1, ctimeMs: 1, size: 42 }) }
    });
    const run = async () => ({ exitCode: 0, openocdTail: ["EP_XRDAP_AP=" + ++queries] });
    const connection = {
        probe: "cmsis-dap.cfg",
        target: "t.cfg",
        transport: "swd",
        selectionIdentity: { kind: "usb", serial: "XRobot-XRDAP-packaged" }
    };
    assert.equal((await dependency.prepareXrDapConnection(connection, null, run)).xrdapMemoryAp, 1);
    assert.equal((await dependency.prepareXrDapConnection(connection, null, run)).xrdapMemoryAp, 1);
    stamp++;
    assert.equal((await dependency.prepareXrDapConnection(connection, null, run)).xrdapMemoryAp, 2);
    assert.equal(queries, 2);
});

scenario("isXrDapProbeCandidate and controller routing gates", () => {
    assert.strictEqual(isXrDapProbeCandidate({ vid: "1d50", pid: "6199" }), true);
    assert.strictEqual(isXrDapProbeCandidate({ serial: "XRobot-XRDAP-AABBCCDDEEFF" }), true);
    assert.strictEqual(isXrDapProbeCandidate({ vid: "1366", pid: "0101" }), false);

    const makeController = ({ rttHolds = false, debug = false } = {}) => ({
        frequencyHz: 1000,
        unlimitedEnabled: () => false,
        session: { options: { backend: "xrdap", xrdapMemoryAp: 0 } },
        consumerTypes: () => ({
            graphs: new Map([["watch", new Map([["x", "u32"]])]]),
            sidebar: new Map()
        }),
        host: {
            _rtt: { requiresSharedSampling: () => rttHolds },
            _debugBridge: { hasSession: debug },
            readElfSymbols: () => ({ memory: { sections: [] } })
        }
    });

    const cfg = {
        get: (key, fallback) => {
            return fallback;
        }
    };
    const items = [{ name: "x", address: 0x20000000, size: 4 }];
    const selected = {
        id: "xr-dap",
        family: "cmsis-dap",
        vid: "1d50",
        pid: "6199",
        serial: "XRobot-XRDAP-0D75FE6232DC3DB439E339E3"
    };
    const other = { id: "other", family: "cmsis-dap", serial: "" };
    const connection = {
        probe: "cmsis-dap.cfg",
        target: "stm32h7x.cfg",
        xrdapMemoryAp: 0,
        transport: "swd",
        samplingAdapterSpeedKhz: 8000,
        targetCheck: { checkId: "target-check", expected: { uid: "0050002B3133510232363235" } },
        selectionIdentity: { kind: "usb", deviceId: selected.id, serial: selected.serial },
        inventory: { devices: [selected, other] }
    };
    const options = {
        cfg,
        connection,
        activeItems: items,
        intervalMs: 1
    };
    assert.strictEqual(selectXrDapSessionConfig({ ...options, controller: makeController({ rttHolds: true }) }), null);
    assert.strictEqual(selectXrDapSessionConfig({ ...options, controller: makeController({ debug: true }) }), null);
    const { config: ok } = selectXrDapSessionConfig({ ...options, controller: makeController() });
    assert.strictEqual(ok.backend, "xrdap");
    assert.strictEqual(ok.clockHz, 8000000);
    assert.strictEqual(ok.spec, `usb:${selected.serial}`);
    assert.strictEqual(ok.targetCheck, connection.targetCheck);
    for (const variant of [{ profile: { backend: "hid" } }, { adapterBackend: "hid" }, { xrdapMemoryAp: null }])
        assert.strictEqual(
            selectXrDapSessionConfig({
                ...options,
                controller: makeController(),
                connection: { ...connection, ...variant }
            }),
            null
        );
    assert.strictEqual(canKeepXrDapSession(makeController(), items), true);
    const composite = { ...items[0], size: 16, isComposite: true };
    assert.strictEqual(canKeepXrDapSession(makeController(), [composite]), true);
    assert.strictEqual(canKeepXrDapSession(makeController(), [{ ...composite, size: 257 }]), true);

    const fallbackController = {
        ...makeController(),
        intervalMs: 1,
        session: { options: connection },
        _vscode: { workspace: { getConfiguration: () => cfg } }
    };
    const override = { get: (key, fallback) => (key === "xrdap.spec" ? `usb:${selected.serial}` : fallback) };
    assert.strictEqual(
        selectXrDapSessionConfig({
            ...options,
            controller: fallbackController,
            cfg: override,
            connection: { ...connection, selectionIdentity: { kind: "usb", deviceId: other.id, serial: "" } }
        }),
        null
    );
    assert.strictEqual(canUpgradeToXrDapSession(fallbackController, items), true);
    assert.strictEqual(canUpgradeToXrDapSession({ ...fallbackController, frequencyHz: 1 }, items), true);
    fallbackController.session.options = { ...connection, xrdapStartFailed: true };
    assert.strictEqual(canUpgradeToXrDapSession(fallbackController, items), false);
});

scenario("Sparse sidebar values retain their acquisition time when a poll ends on a waveform tick", () => {
    let decoded;
    const controller = {
        host: {
            _liveWatchService: {
                decodeConsumerSamples: (samples) => {
                    decoded = samples;
                    return { scalarSamples: [], compositeSamples: [] };
                }
            }
        },
        cachedConsumerTypes: () => ({ sidebar: new Map() }),
        chartConsumers: () => [],
        compositeMap: () => new Map()
    };
    const sample = (name, value) => ({ name, bytes: Buffer.from([value]) });
    deliverRawSampleFrames(
        controller,
        [
            { t: 1000, samples: [sample("shared", 1), sample("sidebar", 5)] },
            { t: 1001, samples: [sample("shared", 2)] }
        ],
        { graphNames: ["shared"], sidebarNames: ["shared", "sidebar"] }
    );
    assert.deepStrictEqual(
        decoded.map(({ name, bytes, t }) => [name, bytes[0], t]),
        [
            ["shared", 2, 1001],
            ["sidebar", 5, 1000]
        ]
    );
});

scenario("selectXrDapSessionConfig supplies settingsIdentity and writeConnectionIdentity", async () => {
    let connCfg = {
        probe: "interface/cmsis-dap.cfg",
        target: "target/stm32h7x.cfg",
        transport: "auto",
        probeSerial: "XRobot-XRDAP-AABBCCDDEEFF",
        adapterSpeedKhz: 4000,
        samplingAdapterSpeedKhz: 12000,
        cmsisDapQuirk: "auto"
    };
    const pcs = new ProbeConnectionService({
        getConfig: () => connCfg,
        prepareConnection: async (request) => resolveProbeConnection(request),
        getSuccessfulConnection: () => ({})
    });
    try {
        const cfg = {
            get: (key, fallback) => (key in connCfg ? connCfg[key] : fallback)
        };
        const controller = {
            frequencyHz: 1000,
            unlimitedEnabled: () => false,
            consumerTypes: () => ({
                graphs: new Map([["watch", new Map([["x", "u32"]])]]),
                sidebar: new Map()
            }),
            host: {
                _rtt: { requiresSharedSampling: () => false },
                _debugBridge: { hasSession: false },
                _probeConnectionService: pcs,
                readElfSymbols: () => ({ memory: { sections: [] } })
            }
        };
        const prepared = await pcs.prepare({ sampling: true });
        const connection = await prepareXrDapConnection(prepared, cfg, async (request) => {
            assert.strictEqual(request.targetCheck, null);
            assert.strictEqual(request.buildCommands()[0], "noinit");
            return { exitCode: 0, openocdTail: ["EP_XRDAP_AP=0"] };
        });
        const { config: sessionOptions } = selectXrDapSessionConfig({
            controller,
            cfg,
            connection,
            activeItems: [{ name: "x", address: 0x20000000, size: 4 }],
            intervalMs: 1
        });
        assert.ok(sessionOptions);
        assert.ok(sessionOptions.settingsIdentity);
        assert.strictEqual(sessionOptions.probeSerial, "XRobot-XRDAP-AABBCCDDEEFF");
        assert.strictEqual(sessionOptions.transport, connection.transport);
        assert.deepStrictEqual(sessionOptions.selectionIdentity, connection.selectionIdentity);
        assert.strictEqual(sessionOptions.selectionIdentity.kind, "usb");
        assert.strictEqual(sessionOptions.selectionIdentity.serial, connCfg.probeSerial);
        assert.strictEqual(sessionOptions.samplingAdapterSpeedKhz, 12000);

        const fakeSession = { options: sessionOptions };
        pcs.markConfigurationChanged([fakeSession]);
        pcs.assertCurrent(fakeSession);
        const identity = writeConnectionIdentity(fakeSession.options);
        assert.strictEqual(identity.kind, "openocd");
        assert.strictEqual(identity.probe, "interface/cmsis-dap.cfg");
        assert.strictEqual(identity.target, "target/stm32h7x.cfg");
        assert.strictEqual(identity.memoryAp, 0);
        assert.deepStrictEqual(writeConnectionIdentity(identity), identity);
        assert.notDeepStrictEqual(writeConnectionIdentity({ ...sessionOptions, xrdapMemoryAp: 1 }), identity);

        connCfg = { ...connCfg, probeSerial: "XRobot-XRDAP-112233445566" };
        pcs.markConfigurationChanged([fakeSession]);
        assert.throws(
            () => pcs.assertCurrent(fakeSession),
            (err) => err && err.code === "PROBE_SESSION_STALE"
        );
        connCfg = { ...connCfg, probeSerial: "", target: "target/stm32wbax.cfg" };
        const noUsb = await pcs.prepare({ sampling: true });
        assert.throws(() => writeConnectionIdentity(noUsb), { code: "PROBE_IDENTITY_UNVERIFIED" });
        const select = (connection) =>
            selectXrDapSessionConfig({
                cfg,
                controller,
                connection,
                activeItems: [{ name: "x", address: 0x20000000, size: 4 }],
                intervalMs: 1
            })?.config ?? null;
        for (const [spec, kind, endpoint] of [
            ["tcp:probe.local:3241", "tcp", "probe.local:3241"],
            ["serial:COM5", "serial", "COM5"],
            ["/dev/ttyUSB1", "serial", "/dev/ttyUSB1"]
        ]) {
            connCfg["xrdap.spec"] = spec;
            const resolved = await prepareXrDapConnection(noUsb, cfg, async (request) => {
                assert.strictEqual(request.targetCheck, null, "offline AP lookup must never insert init");
                return { exitCode: 0, openocdTail: ["EP_XRDAP_AP=1"] };
            });
            const options = select(resolved);
            assert.strictEqual(options.xrdapMemoryAp, 1);
            const id = writeConnectionIdentity(options);
            assert.strictEqual(id.selectionIdentity.kind, kind);
            assert.strictEqual(id.selectionIdentity.endpoint, endpoint);
            assert.strictEqual(canRememberWrite(options), kind === "tcp");
            if (kind === "serial") assert.notDeepStrictEqual(writeConnectionIdentity(select(resolved)), id);
            pcs.assertCurrent({ options });
            connCfg["xrdap.spec"] = "tcp:other.local:3241";
            assert.throws(() => pcs.assertCurrent({ options }), { code: "PROBE_SESSION_STALE" });
        }
        for (const [exitCode, marker] of [
            [0, ""],
            [0, "EP_XRDAP_AP=256"],
            [1, "EP_XRDAP_AP=1"]
        ]) {
            const unresolved = await prepareXrDapConnection(noUsb, cfg, async () => ({
                exitCode,
                openocdTail: [marker]
            }));
            assert.strictEqual(select(unresolved), null);
        }
    } finally {
        pcs.dispose();
    }
});

scenario("compileXrDapPlan routes constant-offset runtimeLayout graph scalars to hardware", async () => {
    const runtimeLayout = {
        root: 0,
        types: [
            {
                kind: "class",
                byteSize: 16,
                fields: [
                    { name: "ptr", type: 1, offset: 0 },
                    { name: "yaw", type: 2, offset: 8 }
                ]
            },
            { kind: "pointer", byteSize: 4, target: 2 },
            { kind: "scalar", byteSize: 4, watchType: "f32" }
        ]
    };
    const watch = {
        name: "gimbal.yaw",
        address: 0x24000000,
        size: 16,
        type: "f32",
        runtimeLayout,
        runtimeSegments: [{ kind: "member", name: "yaw" }],
        runtimeRanges: [{ start: 0x24000000, end: 0x24010000 }]
    };

    const graphOnly = compileXrDapPlan({
        graphItems: [watch],
        sidebarItems: [],
        ramSectionRanges: [{ start: 0x24000000, end: 0x24010000 }],
        frequencyHz: 1000,
        memoryAp: 0,
        unlimited: true,
        unlimitedPeriodUs: 200
    });
    assert.strictEqual(graphOnly.supported, true);
    assert.strictEqual(graphOnly.hostItems.length, 0);
    assert.strictEqual(graphOnly.items.length, 1);
    assert.strictEqual(graphOnly.items[0].addr, 0x24000008);
    assert.strictEqual(graphOnly.items[0].size, 4);
    assert.strictEqual(graphOnly.unlimitedActive, true);

    const withSidebar = compileXrDapPlan({
        graphItems: [watch],
        sidebarItems: [watch],
        ramSectionRanges: [{ start: 0x24000000, end: 0x24010000 }],
        frequencyHz: 1000,
        memoryAp: 0,
        unlimited: true,
        unlimitedPeriodUs: 200
    });
    assert.strictEqual(withSidebar.supported, true);
    assert.strictEqual(withSidebar.items.length, 1);
    assert.strictEqual(withSidebar.hostItems.length, 0);
    assert.strictEqual(withSidebar.unlimitedActive, true);
}).then(() => console.log("XRDAP plan tests passed"));

scenario("Only proven alias and std::array storage can stream; sidebar keeps the leaf address", () => {
    const { fixedGraphScalar } = require("../src/sampling/streamReadPlan");
    const { decodeSubscriptionValues } = require("../src/xrdapFrames");
    const types = [
        { kind: "alias", target: 1, byteSize: 16 },
        {
            kind: "class",
            typeName: "std::array<uint64_t, 2>",
            stl: "array",
            args: [4],
            byteSize: 16,
            fields: [{ name: "_M_elems", memberRole: "internal", offset: 0, type: 2 }]
        },
        { kind: "alias", target: 3, byteSize: 16 },
        { kind: "array", target: 4, count: 2, byteSize: 16 },
        { kind: "alias", target: 5, byteSize: 8 },
        { kind: "scalar", watchType: "u64", byteSize: 8 }
    ];
    const w = {
        address: 4096,
        size: 16,
        name: "a[1]",
        type: "u64",
        runtimeRanges: [{ start: 4096, end: 4112 }],
        runtimeLayout: { root: 0, types },
        runtimeSegments: [{ kind: "index", index: 1 }]
    };
    assert.equal(fixedGraphScalar(w).address, 4104);
    assert.equal(
        fixedGraphScalar({ ...w, runtimeSegments: [{ kind: "member", name: "_M_elems" }, ...w.runtimeSegments] })
            .address,
        4104
    );
    for (const index of [-1, 2, 0.5])
        assert.equal(fixedGraphScalar({ ...w, runtimeSegments: [{ kind: "index", index }] }), null);
    for (const [id, patch] of [
        [0, { target: 0 }],
        [4, { target: 99 }],
        [4, { byteSize: 4 }],
        [1, { stl: "vector" }],
        [1, { stl: "string" }],
        [3, { count: 1 }],
        [5, { kind: "pointer" }],
        [5, { unobservable: true }]
    ]) {
        const copy = structuredClone(w);
        Object.assign(copy.runtimeLayout.types[id], patch);
        assert.equal(fixedGraphScalar(copy), null);
    }
    for (const patch of [{ virtual: true }, { bitSize: 1 }, { offset: 1 }, { expression: [] }, { isBase: true }]) {
        const copy = structuredClone(w);
        Object.assign(copy.runtimeLayout.types[1].fields[0], patch);
        assert.equal(fixedGraphScalar(copy), null);
    }
    const plan = compileXrDapPlan({ graphItems: [w], sidebarItems: [w], memoryAp: 0, unlimited: true });
    const sample = decodeSubscriptionValues({ tick: 251n, values: [{ bytes: Buffer.alloc(8) }] }, plan.reads, 249n)[0];
    assert.equal(sample.address, 4104);
    assert.equal(sample.sidebar, true);
    assert.equal(sample.graph, true);
});

scenario("Dense packet transfer preserves bytes, exact times and sidebar phases", () => {
    const { packFrames, unpackFrames } = require("../src/sampling/framePacket");
    const frames = Array.from({ length: 40 }, (_, i) => ({
        t: 1e12 + i / 2,
        samples: [
            {
                name: "v",
                bytes: new Uint8Array([i, 255]),
                failed: false,
                sidebar: i === 1,
                graph: true,
                ...(i === 1 ? { fixedSidebar: true, address: 4098 } : {})
            }
        ]
    }));
    const p = packFrames(frames);
    assert.deepStrictEqual(unpackFrames(structuredClone(p, { transfer: [p.data.buffer, p.times.buffer] })), frames);
    frames[5].samples[0].failed = true;
    assert.equal(packFrames(frames), null);
});

scenario("Viewport descriptors omit runtime graphs but retain the exact channel identity", () => {
    const { buildChartHistoryItems } = require("../src/services/liveWatchService");
    const watch = {
        name: "gimbal.y",
        address: 4096,
        type: "f32",
        runtimeLayout: { root: 1 },
        compositeLayout: {},
        layoutExpansions: {}
    };
    const [item] = buildChartHistoryItems([watch], elfSymbols);
    assert.deepStrictEqual(item, { name: watch.name, address: 4096, type: "f32" });
    assert.equal(watch.runtimeLayout.root, 1);
});

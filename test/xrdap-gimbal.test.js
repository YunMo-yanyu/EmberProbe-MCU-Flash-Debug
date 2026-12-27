"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const elf = require("../src/elfSymbols");
const { parseDwarfInternal } = require("../src/dwarf/parser");
const { bindVariableSymbols } = require("../src/dwarf/types");
const { resolveRuntimeLayout, createRuntimeLayoutResolver } = require("../src/dwarf/runtimeTypes");
const { compileXrDapPlan } = require("../src/xrdapPlan");
const { fixedGraphScalar } = require("../src/sampling/streamReadPlan");

function gimbalItems(file) {
    const buffer = fs.readFileSync(file);
    const dwarf = parseDwarfInternal(buffer, { filePath: file });
    const symbols = elf.refineSameNameSymbols(elf.parseElfSymbols(buffer).symbols, dwarf.variables).symbols;
    const root = symbols.find((s) => s.name.startsWith("_ZZ") && s.name.endsWith("6gimbal"));
    assert.ok(root);
    const layout = resolveRuntimeLayout(
        root.name,
        createRuntimeLayoutResolver(bindVariableSymbols(dwarf, symbols), symbols)
    );
    const paths = [
        "state_.time_us",
        "command_.host_tick",
        "command_.yaw",
        "command_.yaw_dot",
        "command_.pit",
        "command_.pit_dot",
        ...["small_pitch", "yaw[1]"].flatMap((axis) =>
            [
                "control." + axis + ".target",
                "observation." + axis + ".absolute",
                "observation." + axis + ".gyro",
                "control." + axis + ".torque"
            ].map((p) => "state_." + p)
        )
    ];
    const watches = require("../src/validation").normalizeWatchList(
        paths.map((p) => ({ name: root.name + "." + p })),
        [{ ...root, runtimeLayout: layout }]
    );
    assert.equal(watches.length, 14);
    const active = require("../src/services/liveWatchService").buildActiveReadPlan([watches, watches], elf, [{}, {}]);
    return active.map((item) => ({ ...item, runtimeRanges: [{ start: root.address, end: root.address + root.size }] }));
}
if (require.main === module && process.env.XRDAP_GIMBAL_ELF) {
    const graphItems = gimbalItems(process.env.XRDAP_GIMBAL_ELF);
    for (const item of graphItems) assert.ok(fixedGraphScalar(item), item.name);
    for (const sidebarItems of [[], graphItems]) {
        const plan = compileXrDapPlan({ graphItems, sidebarItems, memoryAp: 0, unlimited: true });
        assert.equal(plan.hostItems.length, 0);
        assert.equal(plan.items.length, 14);
        assert.equal(plan.unlimitedActive, true);
        console.log("Gimbal", plan.items.length, plan.hostItems.length, plan.unlimitedActive);
    }
}
module.exports = { gimbalItems };

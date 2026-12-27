"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { existsSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");

const { t } = require("../i18n");
const KEY = "emberprobe.radioTarget";
const SERIAL = /^XRobot-XRDAP-[0-9A-F]{12}$/i;
const execute = promisify(execFile);

async function cli(args) {
    const local = join(homedir(), "Applications", "XRDAP-Host", "target", "release", "xrdap");
    const { stdout } = await execute(existsSync(local) ? local : "xrdap", args, {
        timeout: args[1] === "pair" ? 18000 : 6000,
        maxBuffer: 65536
    });
    return stdout;
}

function parseRoute(output) {
    const [header, ...rows] = output.trim().split(/\r?\n/);
    const match = /^route (AUTO|LOCAL|HOST|REMOTE) ([0-7]) ([0-3])$/.exec(header);
    if (!match || match[3] === "1") throw new Error("XR-DAP 路由无效或正在配对");
    const peers = new Map();
    for (const row of rows) {
        const peer = /^peer ([0-7]) ([A-F0-9]{12}) ([A-F0-9]{8})$/.exec(row);
        if (!peer || peers.has(peer[1])) throw new Error("XR-DAP 槽位数据异常");
        peers.set(peer[1], { slot: peer[1], mac: peer[2], link: peer[3] });
    }
    return { mode: match[1], active: match[2], peers };
}

function identity(peer) {
    return peer ? `HOST/${peer.slot}/${peer.mac}/${peer.link}` : "LOCAL";
}

async function route(run, serial, args = []) {
    if (!SERIAL.test(serial)) throw new Error("XR-DAP USB 序列号无效");
    return parseRoute(await run(["radio", "route", "-p", "usb:" + serial, ...args]));
}

function selectionRequired(message) {
    return Object.assign(new Error(message), { code: "XRDAP_TARGET_REQUIRED" });
}

function verify(current, expected) {
    const peer = current.peers.get(current.active);
    if (current.mode === "LOCAL" && expected === "LOCAL") return;
    if (current.mode === "HOST" && peer && identity(peer) === expected) return;
    throw selectionRequired("XR-DAP 目标已改变或处于 AUTO，请重新运行 EmberProbe: XR-DAP 选择目标");
}

async function checkRoute(state, connection, run = cli, expectedTarget = undefined) {
    const usb = connection.selectionIdentity;
    const serial = usb?.serial || connection.probeSerial || "";
    if (
        connection.probeSerial &&
        connection.probeSerial !== serial &&
        (SERIAL.test(connection.probeSerial) || SERIAL.test(serial))
    )
        throw new Error("XR-DAP 的请求序列号与实际探针不一致");
    const pin = state.get(KEY);
    if (pin && usb?.family === "cmsis-dap" && serial !== pin.serial)
        throw selectionRequired("CMSIS-DAP 与工作区锁定的 XR-DAP 不一致，请检查探针选择");
    if (!SERIAL.test(serial)) return null;
    if ((pin && pin.serial !== serial) || usb?.kind !== "usb" || usb.serial !== serial)
        throw selectionRequired("请先运行 EmberProbe: XR-DAP 选择目标，锁定本地或无线槽位");
    const current = await route(run, serial);
    if (expectedTarget !== undefined) {
        // A confirmed deployment must never auto-switch routes, even on an unpaired device.
        const confirmed = state.get(KEY);
        if ((confirmed?.target ?? "LOCAL") !== expectedTarget || (confirmed?.serial ?? serial) !== serial)
            throw selectionRequired("XR-DAP 目标已改变，请重新确认部署");
        verify(current, expectedTarget);
        return { serial, target: expectedTarget, limited: confirmed?.limited ?? false };
    }
    if (!pin || pin.target === "LOCAL") {
        // Never repurpose a paired REMOTE or silently migrate a pin to a different USB probe.
        if (!current.peers.size && current.mode !== "LOCAL") {
            verify(await route(run, serial, ["local"]), "LOCAL");
        } else verify(current, "LOCAL");
        return pin ?? { serial, target: "LOCAL", limited: false };
    }
    verify(current, pin.target);
    return pin;
}

function targetLabel(state) {
    const pin = state?.get?.(KEY);
    if (!SERIAL.test(pin?.serial)) return "";
    const [mode, slot, mac] = String(pin.target).split("/");
    return (
        pin.serial.slice(-4) +
        " → " +
        (mode === "LOCAL" ? "LOCAL" : "ID " + (Number(slot) + 1) + " · " + mac?.slice(-4))
    );
}

async function listHosts(run) {
    return [
        ...new Set(
            Array.from((await run(["list"])).matchAll(/-p usb:(XRobot-XRDAP-[A-F0-9]{12})(?=\s|$)/gi), (m) => m[1])
        )
    ];
}

async function saveTarget(run, state, serial, peer, limited, alias) {
    const target = identity(peer);
    const args = peer
        ? ["host", ...(alias ? ["--alias", alias] : ["--slot", peer.slot]), "--mac", peer.mac, "--link", peer.link]
        : ["local"];
    verify(await route(run, serial, args), target);
    const pin = { serial, target, limited };
    await state.update(KEY, pin);
    return pin;
}

// Guard both entry points before acquiring our own lease. A command can change
// hardware even if its readback or the subsequent workspace write fails.
async function withRadioAccess(vscode, host, run, task) {
    if (!vscode.workspace.isTrusted) throw new Error(t(host.language, "radio.trust"));
    host._assertConnectionEditable({ probeSerial: true });
    const coordinator = host._probeCoordinator;
    const lease = coordinator.acquire("backendSetup");
    const changed = new Set();
    const executeCommand = (args) => {
        if (
            args[0] === "radio" &&
            (["pair", "clear", "select"].includes(args[1]) || (args[1] === "route" && args.length > 4))
        )
            changed.add(args[3].slice(4));
        return run(args);
    };
    try {
        await coordinator.waitForIdleRelease();
        return await task(executeCommand, (serial) => changed.add(serial));
    } finally {
        lease.release();
        if (changed.size) {
            host._probeConnectionService.invalidateRadioTargets(changed);
            host._resolvedProbeConnection = null;
            host.connectionConfigurationChanged();
            host._webviewView?.webview.postMessage({
                type: "radioTarget",
                label: targetLabel(host._context?.workspaceState)
            });
        }
    }
}

async function chooseTarget(vscode, state, host, executeCli = cli) {
    const ui = vscode.window;
    const lang = host.language;
    return withRadioAccess(vscode, host, executeCli, async (run, markChanged) => {
        const ids = await listHosts(run);
        const reset = t(lang, "radio.unlock");
        if (state.get(KEY)) ids.push(reset);
        if (!ids.length) throw new Error(t(lang, "radio.notFound"));
        const serial = await ui.showQuickPick(ids, { title: t(lang, "radio.chooseHost") });
        if (!serial) return;
        if (serial === reset) {
            if (
                (await ui.showWarningMessage(
                    t(lang, "radio.unlockHint"),
                    { modal: true },
                    t(lang, "radio.unlockAction")
                )) === t(lang, "radio.unlockAction")
            ) {
                const previous = state.get(KEY);
                await state.update(KEY, undefined);
                if (previous) markChanged(previous.serial);
            }
            return;
        }
        const current = await route(run, serial);
        const choices = [{ label: t(lang, "radio.wired") + " LOCAL", peer: null, limited: false }];
        for (const peer of current.peers.values()) {
            for (const limited of [true, false]) {
                choices.push({
                    label: `${t(lang, "radio.wireless", { id: Number(peer.slot) + 1 })} · ${peer.mac} · ${limited ? t(lang, "radio.limited") : t(lang, "radio.original")}`,
                    peer,
                    limited
                });
            }
        }
        const choice = await ui.showQuickPick(choices, {
            title: `${serial} · ${t(lang, "radio.routeSummary", { mode: current.mode, id: Number(current.active) + 1 })}`
        });
        if (!choice) return;
        const { peer, limited } = choice;
        if (
            (await ui.showWarningMessage(
                `${serial} → ${choice.label} · ${t(lang, "radio.persist")}`,
                { modal: true },
                t(lang, "radio.save")
            )) !== t(lang, "radio.save")
        )
            return;
        await saveTarget(run, state, serial, peer, limited);
        void ui.showInformationMessage(`XR-DAP · ${serial} → ${choice.label} · ${t(lang, "radio.sidebar")}`);
    });
}

module.exports = {
    withRadioAccess,
    targetLabel,
    checkRoute,
    chooseTarget,
    parseRoute,
    cli,
    listHosts,
    saveTarget,
    KEY,
    SERIAL,
    route,
    verify
};

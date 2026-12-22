"use strict";
const { t } = require("../i18n");

const { radioRoute } = require("../controllers/xrdapRoutes");
const { withRadioAccess, cli, listHosts, saveTarget, SERIAL, KEY } = require("./xrdapRadio");
const { renderRadio } = require("../xrdapPeersView");

function parseStatus(output, lang = "zh") {
    const [header, ...rows] = output.trim().split(/\r?\n/);
    const fields =
        /^(?:Radio: setting=|无线：配置角色=)(AUTO|LOCAL|HOST|REMOTE)(?:, role=|，当前角色=)([^,，]+)(?:, pair=|，配对=)(idle|pairing|paired|failed|空闲|配对中|已完成|失败)(?:, active_slot=|，活动槽位=)([0-7])(?:,|，)/.exec(
            header
        );
    const invalid = new Error(t(lang, "radio.invalidTable"));
    if (!fields || rows.length !== 8) throw invalid;
    const [, mode, role, pairing, active] = fields;
    const slots = rows.map((row, i) => {
        const m =
            /^\s*(\*?)\[([0-7])\]\s+(empty|online|paired|空|在线|已配对)\s+(.+?)\s+([A-F0-9]{12}|-)\s+(-?\d+ dBm|-)\s+(?:0x([A-F0-9]{8})|-)\s*$/.exec(
                row
            );
        if (!m || m[2] !== String(i) || Boolean(m[1]) !== (active === m[2])) throw invalid;
        const [, , slot, status, alias, mac, rssi, link] = m;
        const empty = ["empty", "空"].includes(status);
        if (empty !== (mac === "-") || empty !== !link) throw invalid;
        return {
            slot,
            alias: alias === "-" ? "" : alias,
            mac: empty ? "" : mac,
            link,
            online: ["online", "在线"].includes(status),
            rssi
        };
    });
    return {
        mode,
        role: { 远端: "remote", 主机: "host", 本地: "local" }[role] ?? role,
        pairing: { 配对中: "pairing", 已完成: "paired", 失败: "failed", 空闲: "idle" }[pairing] ?? pairing,
        active,
        slots
    };
}

function fingerprint(data) {
    return JSON.stringify([data.mode, data.active, data.slots.map((p) => [p.mac, p.link, p.alias])]);
}

function aliasError(value, lang = "zh") {
    if (typeof value === "string" && /^\+?0*[0-7]$/.test(value)) return t(lang, "radio.aliasConflict");
    if (
        typeof value !== "string" ||
        Buffer.byteLength(value) > 16 ||
        /\p{Cc}/u.test(value) ||
        value.startsWith("-") ||
        value.trim() !== value
    )
        return t(lang, "radio.invalidAlias");
}

function device(run, serial, lang = "zh") {
    if (!SERIAL.test(serial)) throw new Error(t(lang, "radio.invalidSerial"));
    return (op, ...args) => run(["radio", op, "-p", "usb:" + serial, ...args]);
}

async function readStatus(call, scan = false, lang = "zh") {
    return parseStatus(await call(scan ? "scan" : "status"), lang);
}

async function assertFresh(call, data, lang) {
    const current = await readStatus(call, false, lang);
    if (current.pairing === "pairing" || fingerprint(current) !== fingerprint(data))
        throw new Error(t(lang, "radio.stale"));
}

async function change(ui, state, run, model, msg, alive, lang = "zh") {
    const { serial, data, ids } = model;
    const call = device(run, serial, lang);
    const { action, value } = msg;
    const p = typeof msg.slot === "string" && /^[0-7]$/.test(msg.slot) ? data.slots[Number(msg.slot)] : null;
    const label = p ? "ID " + (Number(p.slot) + 1) + " " + p.mac : "";
    let detail, apply;
    if (action === "alias" && p) {
        const name = await ui.showInputBox({
            title: serial + " · " + label,
            prompt: t(lang, "radio.aliasPrompt"),
            value: p.alias,
            validateInput: (name) => aliasError(name, lang)
        });
        if (name === undefined || name === p.alias) return;
        if (name && data.slots.some((s) => s.slot !== p.slot && s.alias === name))
            throw new Error(t(lang, "radio.aliasConflict"));
        if (aliasError(name, lang)) throw new Error(aliasError(name, lang));
        detail = label + " · " + (name ? t(lang, "radio.aliasSave", { name }) : t(lang, "radio.aliasClear"));
        apply = () => call("alias", p.slot, ...(name ? [name] : []));
    } else if (action === "cycle" && typeof value === "string" && /^(paired|all|limit [1-8])$/.test(value)) {
        detail = t(lang, "radio.saveRange", { value });
        apply = () => call("cycle", ...value.split(" "));
    } else if (action === "pair" && p) {
        let other;
        if (ids.length > 1) {
            const pick = await ui.showQuickPick(
                [
                    { label: t(lang, "radio.manual") },
                    ...ids.filter((id) => id !== serial).map((id) => ({ label: id, id }))
                ],
                { title: t(lang, "radio.pickOther") }
            );
            if (!pick) return;
            if (pick.id) {
                const remote = device(run, pick.id, lang);
                const snapshot = await readStatus(remote, false, lang);
                if (!snapshot.slots.some((s) => !s.mac)) throw new Error(t(lang, "radio.full"));
                const selected = await ui.showQuickPick(
                    snapshot.slots
                        .filter((s) => !s.mac)
                        .map((s) => ({ label: "ID " + (Number(s.slot) + 1), slot: s.slot })),
                    { title: pick.id + " · " + t(lang, "radio.otherSlot") }
                );
                if (!selected) return;
                other = { serial: pick.id, remote, snapshot, slot: selected.slot };
            }
        }
        detail =
            label +
            (p.mac ? " · " + t(lang, "radio.replace") : "") +
            " · " +
            (other
                ? t(lang, "radio.dual", { serial: other.serial, id: Number(other.slot) + 1 })
                : t(lang, "radio.single")) +
            " · " +
            t(lang, "radio.nearby");
        apply = async () => {
            if (other) await assertFresh(other.remote, other.snapshot, lang);
            if (!alive()) return;
            const jobs = [call("pair", p.slot)];
            if (other) jobs.push(other.remote("pair", other.slot));
            const results = await Promise.allSettled(jobs);
            const failure = results.find((r) => r.status === "rejected");
            if (failure) throw failure.reason;
            const after = await readStatus(call, false, lang);
            const peer = after.slots[Number(p.slot)];
            if (!peer.mac || after.pairing !== "paired") throw new Error(t(lang, "radio.unverified"));
            if (other) {
                const back = (await readStatus(other.remote, false, lang)).slots[Number(other.slot)];
                if (
                    peer.mac !== other.serial.slice(-12).toUpperCase() ||
                    back.mac !== serial.slice(-12).toUpperCase() ||
                    peer.link !== back.link
                )
                    throw new Error(t(lang, "radio.wrongPair"));
            }
        };
    } else if (action === "clear" && p?.mac) {
        detail = t(lang, "radio.remove", { label });
        apply = () => call("clear", p.slot);
    } else if (action === "clearAll") {
        detail = t(lang, "radio.removeAll");
        apply = () => call("clear", "--all");
    } else if (action === "select" && p && p.slot !== data.active) {
        detail = t(lang, "radio.switch", { label });
        apply = () => call("select", p.slot);
    } else if (action === "remote") {
        detail = t(lang, "radio.toRemote");
        apply = () => call("route", "remote");
    } else if (action === "auto") {
        detail = t(lang, "radio.toAuto");
        apply = () => call("route", "auto");
    } else if (action === "local" || (action === "target" && p?.mac)) {
        const peer = action === "local" ? null : p;
        const limited = !!peer && value === "limited";
        detail = t(lang, "radio.pin", {
            label: peer
                ? (peer.alias ? peer.alias + " · " + label : label) +
                  " · " +
                  t(lang, limited ? "radio.limited" : "radio.original")
                : t(lang, "radio.wired")
        });
        apply = () => saveTarget(run, state, serial, peer, limited, msg.alias);
    } else throw new Error(t(lang, "radio.invalid"));
    if (
        (await ui.showWarningMessage(
            serial + " · " + detail + " · " + t(lang, "radio.disconnect"),
            { modal: true },
            t(lang, "radio.confirm")
        )) !== t(lang, "radio.confirm") ||
        !alive()
    )
        return;
    await assertFresh(call, data, lang);
    if (alive()) return await apply();
}

async function chooseAlias(vscode, state, host, request, executeCli = cli) {
    const lang = host.language;
    const { serial, alias, mac, link, limited = false } = request;
    if (typeof serial !== "string" || !alias || aliasError(alias, lang) || typeof limited !== "boolean")
        throw new Error(t(lang, "radio.invalid"));
    return withRadioAccess(vscode, host, executeCli, async (run) => {
        const data = await readStatus(device(run, serial, lang), false, lang);
        const matches = data.slots.filter((p) => p.alias === alias);
        const peer = matches[0];
        if (
            matches.length !== 1 ||
            !peer.mac ||
            (mac !== undefined && peer.mac !== mac) ||
            (link !== undefined && peer.link !== link) ||
            data.pairing === "pairing"
        )
            throw new Error(t(lang, "radio.stale"));
        return change(
            vscode.window,
            state,
            run,
            { serial, data },
            { action: "target", slot: peer.slot, value: limited ? "limited" : "original", alias },
            () => true,
            lang
        );
    });
}

function registerRadioPanel(vscode, state, host, executeCli = cli) {
    let panel;
    const command = vscode.commands.registerCommand("mcu-vscode.xrdapPeers", () => {
        if (panel) {
            panel.reveal();
            return;
        }
        const view = vscode.window.createWebviewPanel(
            "emberprobe.xrdapPeers",
            t(host.language, "radio.title"),
            vscode.ViewColumn.Active,
            { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true }
        );
        panel = view;
        const alive = () => panel === view;
        let model = { ids: [], serial: "" },
            busy = false,
            revision = 0;
        const draw = (error = "") => {
            if (alive())
                view.webview.html = renderRadio({
                    ...model,
                    lang: host.language,
                    revision: ++revision,
                    error,
                    pin: state.get(KEY)
                });
        };
        view.onDidDispose(() => {
            if (alive()) panel = undefined;
        });
        async function update(message) {
            if (!alive() || busy || message?.revision !== revision) return;
            const msg = radioRoute(message, model);
            if (!msg) return;
            busy = true;
            const lang = host.language;
            let acquired = false;
            try {
                await withRadioAccess(vscode, host, executeCli, async (run) => {
                    acquired = true;
                    if (!alive()) return;
                    if (msg.action === "refresh") {
                        const ids = await listHosts(run);
                        const serial = ids.includes(model.serial)
                            ? model.serial
                            : ids.includes(state.get(KEY)?.serial)
                              ? state.get(KEY).serial
                              : ids.length === 1
                                ? ids[0]
                                : "";
                        model = { ids, serial };
                    } else if (msg.action === "host" && model.ids.includes(msg.value)) {
                        model = { ids: model.ids, serial: msg.value };
                    } else if (model.data && msg.action !== "scan") {
                        await change(vscode.window, state, run, model, msg, alive, lang);
                    } else if (!model.data) return draw();
                    if (model.serial && alive()) {
                        const call = device(run, model.serial, lang);
                        const scanned = msg.action === "scan";
                        const data = await readStatus(call, scanned, lang);
                        const cycle = await call("cycle")
                            .then((r) => r.trim())
                            .catch(() => "");
                        model = { ids: model.ids, serial: model.serial, data, scanned, cycle };
                    }
                    draw();
                });
            } catch (err) {
                model =
                    msg.action === "scan" && acquired
                        ? { ...model, scanned: false }
                        : { ids: model.ids, serial: model.serial };
                draw(
                    err.code === "ENOENT" ? t(lang, "radio.missing") : String(err.stderr || err.message).slice(0, 500)
                );
            } finally {
                busy = false;
            }
        }
        view.webview.onDidReceiveMessage(update);
        return update({ type: "refresh", revision });
    });
    return {
        dispose() {
            panel?.dispose();
            command.dispose();
        }
    };
}
module.exports = { chooseAlias, registerRadioPanel, parseStatus, aliasError, change };

"use strict";
const { t } = require("./i18n");
const { loadWebviewAsset } = require("./webviewTemplate");
const { randomBytes } = require("node:crypto");
function esc(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}
function button(action, text, slot = "", cls = "") {
    return `<button class="${cls}" data-action="${action}" data-slot="${slot}">${text}</button>`;
}
function options(values, selected) {
    return values
        .map(([v, label]) => `<option value="${esc(v)}" ${v === selected ? "selected" : ""}>${esc(label)}</option>`)
        .join("");
}
function renderRadio({
    ids,
    serial,
    data = undefined,
    cycle = "",
    scanned = false,
    error,
    pin,
    revision,
    lang = "zh"
}) {
    const tr = (key, params = {}) => esc(t(lang, key, params));
    const labels = {
        idle: tr("radio.idle"),
        pairing: tr("radio.running"),
        paired: tr("radio.done"),
        failed: tr("radio.failed"),
        local: tr("radio.roleLocal"),
        host: tr("radio.roleHost"),
        remote: tr("radio.roleRemote")
    };
    const nonce = randomBytes(16).toString("hex");
    const cycles = [
        ["paired", tr("radio.pairedOnly")],
        ["all", tr("radio.all")],
        ...Array.from({ length: 8 }, (_, i) => ["limit " + (i + 1), tr("radio.range", { n: i + 1 })])
    ];
    const active = data?.slots[Number(data.active)];
    const locked =
        pin &&
        pin.serial === serial &&
        (data?.mode === "LOCAL"
            ? pin.target === "LOCAL"
            : data?.mode === "HOST" &&
              active?.mac &&
              pin.target === `HOST/${active.slot}/${active.mac}/${active.link}`);
    const count = data?.slots.filter((p) => p.mac).length;
    const rows = data?.slots
        .map((p) => {
            const current = p === active;
            const status = !p.mac
                ? tr("radio.empty")
                : !scanned
                  ? tr("radio.paired")
                  : p.online
                    ? tr("radio.online")
                    : tr("radio.offline");
            return `<section class="${current ? "active" : ""}">
        <div><strong>ID ${Number(p.slot) + 1}</strong> ${current ? "<b>" + tr("radio.current") + "</b>" : ""}</div>
        <div><strong>${esc(p.alias || (p.mac ? tr("radio.unnamed") : "—"))}</strong><small>${p.mac ? esc(p.mac) + " · " + esc(p.link) : tr("radio.add")}</small></div>
        <div class="${scanned && p.online ? "online" : ""}">${status}${scanned && p.online && p.rssi !== "-" ? "<small>" + esc(p.rssi) + "</small>" : ""}</div>
        <div class="actions">${p.mac ? button("target", tr("radio.target"), p.slot, "primary") : ""}${!current ? button("select", tr("radio.select"), p.slot) : ""}${button("alias", tr("radio.alias"), p.slot)}${button("pair", p.mac ? tr("radio.again") : tr("radio.pair"), p.slot, p.mac ? "" : "primary")}${p.mac ? button("clear", tr("radio.clear"), p.slot, "danger") : ""}</div></section>`;
        })
        .join("");
    return `<!doctype html><html lang="${lang === "en" ? "en" : "zh-CN"}"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
    <style nonce="${nonce}">
${loadWebviewAsset("xrdap", "panel.css")}
    </style></head><body data-revision="${revision}">
    <h1>${tr("radio.title")}</h1>
    <div class="bar"><label for="host">${tr("radio.host")}</label><select id="host"><option value="" disabled ${serial ? "" : "selected"}>${tr("radio.choose")}</option>${options(
        ids.map((id) => [id, id]),
        serial
    )}</select>${button("refresh", tr("radio.refresh"))}${data ? button("scan", tr("radio.scan")) : ""}</div>
    <p id="notice" data-busy="${tr("radio.busy")}" data-pair="${tr("radio.pending")}" role="status"></p>
    ${error ? `<p class="danger" role="alert" id="error">${esc(error)}</p>` : ""}
    ${!data && !error ? `<p>${ids.length ? tr("radio.pick") : tr("radio.none")}</p>` : ""}
    ${
        data
            ? `<div class="bar"><strong>${esc(data.mode)} · ${labels[data.role] ?? esc(data.role)}</strong> ${tr("radio.pairing")} · ${labels[data.pairing] ?? esc(data.pairing)} ${data.mode === "AUTO" ? "" : button("auto", tr("radio.auto"))}${button("remote", tr("radio.roleRemote"))}${button("local", tr("radio.local"))}</div>
    <p>${tr("radio.workspace")} · ${pin ? esc(pin.serial) + " / " + esc(pin.target) + (locked ? " · " + tr("radio.matched") : " · " + tr("radio.mismatch")) : tr("radio.unpinned")}</p>
    <div class="bar">${cycles.some(([v]) => v === cycle) ? `<label for="cycle">${tr("radio.cycle")}</label><select id="cycle">${options(cycles, cycle)}</select>${button("cycle", tr("radio.saveCycle"))}` : tr("radio.noCycle")}
    <label for="rate">${tr("radio.rate")}</label><select id="rate">${options(
        [
            ["original", tr("radio.original")],
            ["limited", tr("radio.limited")]
        ],
        pin?.limited ? "limited" : "original"
    )}</select></div>
    <div class="bar"><h2>${tr("radio.peers")} · ${count} / 8</h2>${count ? button("clearAll", tr("radio.clearAll"), "", "danger") : ""}</div>
    ${rows}
    <p>${scanned ? tr("radio.scanned") : tr("radio.hint")} ${tr("radio.pinHint")}</p>`
            : ""
    }
    <script nonce="${nonce}">
${loadWebviewAsset("xrdap", "panel.js")}
    </script></body></html>`;
}
module.exports = { renderRadio };

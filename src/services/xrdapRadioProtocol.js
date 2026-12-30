"use strict";

const { radioError } = require("./xrdapRadioUsb");

const ROLE = Object.freeze({ AUTO: 0, LOCAL: 1, HOST: 2, REMOTE: 3 });
const SETTINGS = 0x13;
const ROLE_SET = 0x14;
const PEERS = 0x21;
const SELECT = 0x22;
const INVALID = "XRDAP_RADIO_PROTOCOL";

async function exchange(request, op, length, ...args) {
    const b = await request(Buffer.from([op, ...args]));
    if (!Buffer.isBuffer(b) || b.length < 2 || b[0] !== op)
        throw radioError(INVALID, "XR-DAP USB control response does not match the request");
    if (b[1] !== 0) {
        if (b.length !== 2) throw radioError(INVALID, "Invalid XR-DAP control error response");
        if (b[1] === 5) throw radioError("XRDAP_RADIO_BUSY", "XR-DAP is busy; stop sampling or pairing first");
        if (b[1] === 0xf2 || (op === PEERS && args.length === 0 && b[1] === 3))
            throw radioError("XRDAP_RADIO_UNSUPPORTED", "This firmware does not support XR-DAP multi-slot control");
        throw radioError("XRDAP_RADIO_STATUS", `XR-DAP rejected control command (status ${b[1]})`);
    }
    if (b.length !== length) throw radioError(INVALID, "Unexpected XR-DAP radio response length");
    return b;
}

function peerKey(uid, link) {
    if (!link || !uid.some((byte) => byte !== 0)) throw radioError(INVALID, "A paired XR-DAP slot has no identity");
    return `${uid.toString("hex")}:${link}`;
}

async function settings(request) {
    const b = await exchange(request, SETTINGS, 24);
    if (b[2] > 3 || b[4] > 1 || b[5] > 1 || b[6] > 2 || b[7] > 3)
        throw radioError(INVALID, "Invalid XR-DAP mode or pairing flags");
    return {
        mode: b[2],
        readyRole: b[6],
        pairing: b[7] === 1,
        safe: b[5] === 1,
        peer: b[4] === 1 ? peerKey(b.subarray(12, 24), b.readUInt32LE(8)) : null
    };
}

async function summary(request) {
    const b = await exchange(request, PEERS, 14);
    if (b[2] < 2 || b[2] > 8 || b[3] >= b[2] || b[4] >= 1 << b[2] || (b[5] & ~b[4]) !== 0)
        throw radioError(INVALID, "Invalid XR-DAP slot table");
    return { count: b[2], slot: b[3], validMask: b[4], onlineMask: b[5] };
}

async function readSlot(request, slot, table) {
    const b = await exchange(request, PEERS, 39, slot);
    if (b[2] !== slot || b[3] !== 1 || b[4] !== Number(slot === table.slot) || b[5] > 1)
        throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP slot table changed during read");
    const alias = b
        .subarray(23, 39)
        .toString("utf8")
        .split("\0")[0]
        .replace(/[\x00-\x1f\x7f]/g, "");
    return { slot, peer: peerKey(b.subarray(11, 23), b.readUInt32LE(7)), alias, online: b[5] === 1 };
}

async function snapshot(request, list = false) {
    const state = await settings(request);
    const table = await summary(request);
    const activeBound = !!(table.validMask & (1 << table.slot));
    if (activeBound !== !!state.peer || state.pairing)
        throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP slot configuration is changing");
    const peers = [];
    if (list) {
        for (let i = 0; i < table.count; i++) {
            if (table.validMask & (1 << i)) peers.push(await readSlot(request, i, table));
        }
    } else if (activeBound) peers.push(await readSlot(request, table.slot, table));
    if (activeBound && peers.find((p) => p.slot === table.slot)?.peer !== state.peer)
        throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP active slot identity changed during read");
    const back = await summary(request);
    if (back.slot !== table.slot || back.validMask !== table.validMask || back.count !== table.count)
        throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP active slot changed during read");
    const remote = !state.safe && state.mode !== ROLE.LOCAL && state.mode !== ROLE.REMOTE && state.peer;
    const verified = await settings(request);
    if (JSON.stringify(state) !== JSON.stringify(verified))
        throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP role or identity changed during read");
    return {
        ...verified,
        ...back,
        peers,
        remote: !!remote,
        key: `${state.mode}:${table.slot}:${state.peer ?? ""}:${Number(state.safe)}`
    };
}

async function changeRoute(request, expected, choice) {
    const old = await snapshot(request, true);
    if (old.key !== expected.key) throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP route changed; pick again");
    if (choice.mode === ROLE.HOST) {
        if (!old.peers.some((p) => p.slot === choice.slot && p.peer === choice.peer))
            throw radioError("XRDAP_RADIO_CHANGED", "The selected XR-DAP peer is no longer paired");
        if (old.slot !== choice.slot) {
            const ack = await exchange(request, SELECT, 4, choice.slot);
            if (ack[2] !== choice.slot || ack[3] !== 1)
                throw radioError(INVALID, "XR-DAP did not acknowledge the selected slot");
        }
    }
    if (![ROLE.HOST, ROLE.LOCAL, ROLE.AUTO].includes(choice.mode))
        throw radioError(INVALID, "Invalid XR-DAP selection");
    if (old.mode !== choice.mode) await exchange(request, ROLE_SET, 2, choice.mode);
    const now = await snapshot(request);
    if (
        now.mode !== choice.mode ||
        (choice.mode === ROLE.HOST && (now.slot !== choice.slot || now.peer !== choice.peer))
    )
        throw radioError("XRDAP_RADIO_CHANGED", "XR-DAP route readback differs from the requested target");
    return now;
}

module.exports = { ROLE, snapshot, changeRoute, settings, summary };

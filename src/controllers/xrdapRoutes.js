"use strict";
const { routeFor } = require("./webviewRoutes");

const slot = (message) => typeof message.slot === "string" && /^[0-7]$/.test(message.slot);
const noSlot = (message) => message.slot === "" || message.slot === undefined;
const routes = {
    refresh: noSlot,
    host: (message, model) => noSlot(message) && model.ids.includes(message.value),
    scan: noSlot,
    alias: slot,
    select: slot,
    pair: slot,
    clear: slot,
    clearAll: noSlot,
    remote: noSlot,
    auto: noSlot,
    local: noSlot,
    target: (message) => slot(message) && ["limited", "original"].includes(message.value),
    cycle: (message) =>
        noSlot(message) && typeof message.value === "string" && /^(paired|all|limit [1-8])$/.test(message.value)
};
function radioRoute(message, model) {
    const validate = routeFor(routes, message);
    if (!validate || !validate(message, model)) return null;
    if (!model.data && !["refresh", "host"].includes(message.type)) return null;
    return { action: message.type, slot: message.slot, value: message.value };
}
module.exports = { radioRoute };

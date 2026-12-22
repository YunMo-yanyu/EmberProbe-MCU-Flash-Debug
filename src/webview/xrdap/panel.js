"use strict";
(() => {
    const api = acquireVsCodeApi();
    const state = { busy: false, revision: Number(document.body.dataset.revision) };
    function send(type, slot, value) {
        if (state.busy) return;
        state.busy = true;
        document.querySelectorAll("button,select").forEach((el) => {
            el.disabled = true;
        });
        const notice = document.getElementById("notice");
        notice.textContent = type === "pair" ? notice.dataset.pair : notice.dataset.busy;
        api.postMessage({ revision: state.revision, type, slot, value });
    }
    const host = document.getElementById("host");
    host.addEventListener("change", () => send("host", "", host.value));
    document.querySelectorAll("button").forEach((el) => {
        el.addEventListener("click", () => {
            const { action, slot } = el.dataset;
            const value = action === "cycle" ? "cycle" : action === "target" ? "rate" : null;
            send(action, slot, value ? document.getElementById(value).value : undefined);
        });
    });
})();

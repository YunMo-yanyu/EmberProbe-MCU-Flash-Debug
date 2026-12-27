"use strict";
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { scenario } = require("./helpers/scenario");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { parseStatus, registerRadioPanel, change, aliasError } = require("../src/services/xrdapPanel");
const serial = "XRobot-XRDAP-020000000001",
    other = "XRobot-XRDAP-020000000002";
function status(mac = "", slot = 0) {
    return (
        "Radio: setting=AUTO, role=remote, pair=paired, active_slot=0, paired=yes, state=standby\n" +
        Array.from(
            { length: 8 },
            (_, i) =>
                "  " +
                (i ? " " : "*") +
                "[" +
                i +
                "] " +
                (i === slot && mac
                    ? "online   <b> 一号         " + mac + "  -71 dBm  0xA1B2C3D4"
                    : "empty    -                -                   -  -")
        ).join("\n")
    );
}
const output = status(other.slice(-12));
async function main() {
    await scenario("Pin only the unique confirmed peer with matching link", async () => {
        const { chooseAlias } = require("../src/services/xrdapPanel");
        const vscode = {
            workspace: { isTrusted: true },
            window: { showWarningMessage: async (_detail, _options, yes) => yes }
        };
        const host = {
            language: "en",
            _assertConnectionEditable() {},
            _probeCoordinator: new ProbeCoordinator(),
            _probeConnectionService: { invalidateRadioTargets() {} },
            connectionConfigurationChanged() {}
        };
        const request = { serial, alias: "<b> 一号", mac: other.slice(-12), link: "A1B2C3D4" };
        let pin;
        const state = {
            update: async (_key, value) => {
                pin = value;
            }
        };
        const calls = [];
        const run = async (args) => {
            if (args[1] === "status") return output;
            calls.push(args);
            return "route HOST 0 0\npeer 0 020000000002 A1B2C3D4\n";
        };
        assert(aliasError("07"));
        for (const params of [{ alias: "missing" }, { link: "00000000" }, { mac: "000000000000" }])
            await assert.rejects(chooseAlias(vscode, state, host, { ...request, ...params }, run));
        assert.equal(calls.length, 0);
        assert.deepEqual(await chooseAlias(vscode, state, host, request, run), pin);
        assert.equal(pin.target, "HOST/0/020000000002/A1B2C3D4");
        assert.deepEqual(calls[0].slice(4), [
            "host",
            "--alias",
            request.alias,
            "--mac",
            request.mac,
            "--link",
            request.link
        ]);
    });
    scenario("parse both CLI languages and reject ambiguous peer tables", () => {
        const cn = output
            .replace(/^Radio:.+/, "无线：配置角色=AUTO，当前角色=远端，配对=已完成，活动槽位=0，已配对=是，状态=待命")
            .replaceAll("empty", "空")
            .replace("online", "在线");
        assert.deepEqual(parseStatus(cn, "en"), parseStatus(output, "zh"));
        const { renderRadio } = require("../src/xrdapPeersView");
        const english = renderRadio({
            ids: [serial],
            serial,
            data: parseStatus(cn, "en"),
            lang: "en",
            scanned: true,
            revision: 1
        });
        assert.match(english, /Scan peers/);
        assert.match(english, /Online/);
        assert.match(english, /Remote/);
        for (const bad of [output.replace("[7]", "[0]"), output.replace("*", " "), output.replace("A1B2C3D4", "X"), ""])
            assert.throws(() => parseStatus(bad));
        assert(!aliasError("底盘 A"));
        assert(aliasError("测试中文过长"));
        assert(aliasError("a\nb"));
    });
    await scenario("real webview buttons dispatch one scoped scan, escape aliases, ignore stale actions", async () => {
        let open, send, dispose;
        const webview = {
            onDidReceiveMessage(fn) {
                send = fn;
            }
        };
        const ui = {
            createWebviewPanel: () => ({
                webview,
                onDidDispose(fn) {
                    dispose = fn;
                },
                dispose() {
                    dispose();
                }
            })
        };
        const vs = {
            commands: {
                registerCommand(_, fn) {
                    open = fn;
                    return { dispose() {} };
                }
            },
            workspace: { isTrusted: true },
            window: ui,
            ViewColumn: { Active: 1 }
        };
        const coordinator = new ProbeCoordinator(),
            calls = [];
        let editable = true,
            invalidated = 0,
            changed = 0;
        const host = {
            _probeCoordinator: coordinator,
            _assertConnectionEditable() {
                if (!editable) throw new Error("not editable");
            },
            _probeConnectionService: {
                invalidateRadioTargets() {
                    invalidated++;
                }
            },
            connectionConfigurationChanged() {
                changed++;
            }
        };
        const reg = registerRadioPanel(vs, { get: () => null }, host, async (args) => {
            calls.push(args);
            if (args[0] === "list") return "-p usb:" + serial;
            return args[1] === "cycle" ? "limit 3" : output;
        });
        await open();
        let sent;
        const dom = new JSDOM(webview.html, {
            runScripts: "dangerously",
            beforeParse(win) {
                win.acquireVsCodeApi = () => ({
                    postMessage(msg) {
                        sent = msg;
                    }
                });
            }
        });
        const doc = dom.window.document;
        assert.equal(doc.querySelectorAll("section").length, 8);
        assert.equal(doc.querySelector("#cycle").value, "limit 3");
        assert(!doc.querySelector("section strong b"));
        assert(!webview.html.includes("-71 dBm"));
        doc.querySelector('[data-action="scan"]').click();
        await send(sent);
        assert(webview.html.includes("-71 dBm"));
        await send(sent);
        assert.deepEqual(
            calls.filter((a) => a[1] === "scan"),
            [["radio", "scan", "-p", "usb:" + serial]]
        );
        const lease = coordinator.acquire("liveWatch");
        await send({ ...sent, revision: 2 });
        assert.match(webview.html, /busy/);
        lease.release();
        vs.workspace.isTrusted = false;
        await send({ type: "refresh", revision: 3 });
        assert.match(webview.html, /受信任/);
        assert(!coordinator.anyActive());
        vs.workspace.isTrusted = true;
        editable = false;
        const previous = calls.length;
        await send({ type: "refresh", revision: 4 });
        assert.match(webview.html, /not editable/);
        assert.equal(calls.length, previous);
        editable = true;
        await send({ type: "refresh", revision: 5 });
        const beforeInvalid = calls.length;
        for (const msg of [
            { type: "clear", slot: "9" },
            { type: "constructor" },
            { type: "host", value: other },
            { type: "cycle", value: "limit 9" },
            { type: "target", slot: "0", value: "invalid" }
        ]) {
            await send({ ...msg, revision: 6 });
        }
        assert.equal(calls.length, beforeInvalid);
        ui.showWarningMessage = () => "确认";
        await send({ type: "select", slot: "1", revision: 6 });
        assert.equal(invalidated, 1);
        assert.equal(changed, 1);
        assert.equal(coordinator.anyActive(), false);
        reg.dispose();
        dom.window.close();
    });
    await scenario("writes require consent, matching snapshots and bounded slots", async () => {
        const model = { ids: [serial], serial, data: parseStatus(output) };
        const ui = { showWarningMessage: () => "确认", showInputBox: () => "新别名" };
        const calls = [];
        const run = async (args) => {
            calls.push(args);
            return output;
        };
        const act = (msg) => change(ui, {}, run, model, msg, () => true);
        await act({ action: "alias", slot: "0" });
        assert.deepEqual(calls.at(-1).slice(4), ["0", "新别名"]);
        await act({ action: "cycle", value: "limit 3" });
        assert.deepEqual(calls.at(-1).slice(4), ["limit", "3"]);
        await assert.rejects(act({ action: "clear", slot: "8" }));
        await assert.rejects(act({ action: "cycle", value: "limit 9" }));
        await assert.rejects(
            change(
                ui,
                {},
                async () => status(),
                model,
                { action: "clearAll" },
                () => true
            ),
            /变化/
        );
        ui.showWarningMessage = () => "取消";
        await act({ action: "clearAll" });
        assert(!calls.some((a) => a[1] === "clear"));
    });
    await scenario("pair two USB devices on independent slots and verify reciprocal link IDs", async () => {
        const model = { ids: [serial, other], serial, data: parseStatus(status()) };
        const ui = { showWarningMessage: () => "确认", showQuickPick: (choices) => choices[1] };
        const paired = new Map();
        const run = async (args) => {
            const id = args[3].slice(4);
            if (args[1] === "pair") {
                paired.set(id, args[4]);
                return "";
            }
            return paired.has(id)
                ? status((id === serial ? other : serial).slice(-12), Number(paired.get(id)))
                : status();
        };
        await change(ui, {}, run, model, { action: "pair", slot: "3" }, () => true);
        assert.deepEqual(
            [...paired],
            [
                [serial, "3"],
                [other, "1"]
            ]
        );
    });
}
main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});

scenario("Sidebar exposes local target selection and pairing without the command palette", () => {
    const view = require("./helpers/render-webview").render(
        require("../src/modernView").getModernWebviewContent({}, "zh")
    );
    try {
        assert.equal(view.document.querySelectorAll("#radioPin").length, 1);
        view.send({ type: "radioTarget", label: "193C → LOCAL" });
        assert.match(view.document.getElementById("radioPin").textContent, /193C → LOCAL/);
        for (const cmd of ["mcu-vscode.xrdapTarget", "mcu-vscode.xrdapPeers"]) {
            view.document.querySelector('[data-command="' + cmd + '"]').click();
            assert.ok(view.messages.some((m) => m.type === "executeCommand" && m.cmd === cmd));
        }
    } finally {
        view.close();
    }
});

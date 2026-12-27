"use strict";

const due = (div, tick) => div === 1 || (div > 1 && tick % BigInt(div) === 0n);

function decodeSubscriptionValues(frame, reads, previousTick = null) {
    const samples = [];
    for (const { name, size, first, end, offset, graphDiv, sidebarDiv, fixedSidebar, address } of reads) {
        const graph = due(graphDiv, frame.tick);
        // For a shared high-rate graph, publish the first real value in each sidebar
        // interval even when the probe skipped its exact divisor tick.
        const sidebar =
            due(sidebarDiv, frame.tick) ||
            (graph &&
                sidebarDiv > 1 &&
                previousTick !== null &&
                previousTick / BigInt(sidebarDiv) < frame.tick / BigInt(sidebarDiv));
        if (!graph && !sidebar) continue;
        if (end === first + 1) {
            const chunk = frame.values[first];
            if (!chunk) continue;
            const bytes =
                chunk.bytes &&
                (offset === 0 && size === chunk.bytes.length
                    ? chunk.bytes
                    : chunk.bytes.subarray(offset, offset + size));
            samples.push({
                name,
                bytes,
                failed: !bytes,
                graph,
                sidebar,
                ...(sidebar && fixedSidebar ? { address, fixedSidebar: true } : {})
            });
            continue;
        }
        const chunks = frame.values.slice(first, end);
        if (chunks.every((chunk) => !chunk)) continue;
        const failed = !chunks.every((chunk) => chunk?.bytes);
        const whole = failed ? null : Buffer.concat(chunks.map((chunk) => chunk.bytes));
        const bytes = whole?.subarray(offset, offset + size) ?? null;
        samples.push({
            name,
            bytes,
            failed,
            graph,
            sidebar,
            ...(sidebar && fixedSidebar ? { address, fixedSidebar: true } : {})
        });
    }
    return samples;
}

function hasMissingTick(reads, previous, next) {
    const first = previous + 1n;
    if (first >= next) return false;
    const occursInGap = (div) => {
        if (!div) return false;
        const step = BigInt(div);
        return ((first + step - 1n) / step) * step < next;
    };
    return reads.some(({ graphDiv, sidebarDiv }) => occursInGap(graphDiv) || occursInGap(sidebarDiv));
}

module.exports = { decodeSubscriptionValues, hasMissingTick };

'use strict';

// Media servers are asked at the same time, a few at once, so one slow or unreachable server no longer delays the others.
const SERVERS_AT_ONCE = 3;

// Runs `work` for every item, at most `limit` at a time, and returns the results in the original order.
async function mapServers(items, work, limit = SERVERS_AT_ONCE) {
    const values = Array.from(items || []);
    const output = new Array(values.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
        while (cursor < values.length) {
            const index = cursor++;
            output[index] = await work(values[index], index);
        }
    }));
    return output;
}

module.exports = { SERVERS_AT_ONCE, mapServers };

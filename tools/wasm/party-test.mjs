#!/usr/bin/env node
// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Tests what the host's page and a friend's page share in a room (pcsx2-wasm/web/party-common.js): seating, and
// the checks on everything that comes over the network. No browser, no BIOS, no dependencies.
//
//   node tools/wasm/party-test.mjs
//
// Passes (exit 0) when every check holds.

import assert from 'node:assert/strict';
import {
	newRoomId, nextFreePlayer, padFromInputs, readName, readPadMessage, readSeat, roomConfig,
} from '../../pcsx2-wasm/web/party-common.js';

// Seating: the first free player, 0 once all are taken.
assert.equal(nextFreePlayer([], 2), 1);
assert.equal(nextFreePlayer([1], 2), 2);
assert.equal(nextFreePlayer([1, 2], 2), 0);
assert.equal(nextFreePlayer([1, 3, 0], 5), 2);
assert.equal(nextFreePlayer([1, 2, 3, 4, 5, 6, 7], 8), 8);

// Pad messages: kept to the standard layout and its ranges; anything else is dropped.
const pad = readPadMessage({ buttons: [1, 0.5, 7, -3, 'x', NaN], axes: [-2, 0.25, Infinity] });
assert.equal(pad.buttons.length, 17);
assert.deepEqual(pad.buttons.slice(0, 7), [1, 0.5, 1, 0, 0, 0, 0]);
assert.deepEqual(pad.axes, [-1, 0.25, 0, 0]);
assert.equal(readPadMessage(null), null);
assert.equal(readPadMessage('pad'), null);
assert.equal(readPadMessage({ buttons: [], axes: {} }), null);
assert.equal(readPadMessage({ buttons: new Array(18).fill(0), axes: [] }), null);

// Names and seats from the network.
assert.equal(readName({ name: '  Sam\u0000\n ' }), 'Sam');
assert.equal(readName({ name: 'x'.repeat(40) }).length, 24);
assert.equal(readName({ name: 42 }), '');
assert.equal(readName(null), '');
assert.deepEqual(readSeat({ player: 3, players: 5 }), { player: 3, players: 5 });
assert.deepEqual(readSeat({ player: 9, players: '5' }), { player: 0, players: 0 });
assert.deepEqual(readSeat(undefined), { player: 0, players: 0 });

// A friend's inputs: gamepad buttons on or off, analog triggers and sticks rounded, the keyboard on top.
const button = (pressed, value) => ({ pressed, value });
const gamepad = {
	buttons: [button(true, 1), button(false, 0.3), ...new Array(4).fill(button(false, 0)), button(false, 0.456),
		button(true, 0), ...new Array(9).fill(button(false, 0))],
	axes: [-0.004, 0.5049, 1, -1],
};
const sent = padFromInputs(gamepad, new Set(['KeyI', 'KeyA']));
assert.equal(sent.buttons[0], 1); // Cross held on the gamepad
assert.equal(sent.buttons[1], 0); // a face button's analog noise is not a press
assert.equal(sent.buttons[3], 1); // Triangle from the keyboard
assert.equal(sent.buttons[6], 0.46); // L2, analog
assert.equal(sent.buttons[7], 1); // R2 pressed without a value
assert.deepEqual(sent.axes, [-1, 0.5, 1, -1]); // A pushes the left stick left; no -0
assert.ok(!Object.is(padFromInputs(gamepad, []).axes[0], -0));
assert.deepEqual(padFromInputs(null, []), { buttons: new Array(17).fill(0), axes: [0, 0, 0, 0] });
// What the host checks, the friend sends: a round trip changes nothing.
assert.deepEqual(readPadMessage(JSON.parse(JSON.stringify(sent))), sent);

// Rooms: unguessable ids, usable in a link, and the id is the password.
const id = newRoomId();
assert.match(id, /^[A-Za-z0-9_-]{22}$/);
assert.notEqual(newRoomId(), id);
assert.deepEqual(roomConfig(id), { appId: 'TabStationToo/party/1', password: id, identity: 'none' });

console.log('party-test: all checks passed');

// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Rooms: what the host's page (party.js) and a friend's page (join.js) share. No imports and no DOM, so that
// tools/wasm/party-test.mjs can check it in Node.

// Trystero only introduces peers with the same app id. The number changes when the messages below change.
export const APP_ID = 'TabStationToo/party/1';

// Messages, by Trystero action: the host tells each friend their player ('seat': { player, players }, player 0
// when all are taken); a friend sends their name ('hello': { name }) and their pad ('pad': { buttons, axes }).
export const ACTIONS = { seat: 'seat', hello: 'hello', pad: 'pad' };

// The fast pad channel. A host whose seat message says fastPad takes a friend's pad here too: unordered and
// never resent, so a lost message never holds back the next one. Each message is the whole pad and a sequence
// number (an older one arriving late is dropped), repeated every PAD_REPEAT_MS so a lost release is lifted
// soon. Both sides create it with this SCTP stream id (negotiated), which Trystero never sees: it would take
// over a channel the other side opened as its own.
export const PAD_CHANNEL = { label: 'pad', id: 42 };
export const PAD_REPEAT_MS = 100;

// The Gamepad API's standard layout: 17 buttons, 0 to 1 (6 and 7 are the analog triggers), and 4 axes, -1 to 1.
export const BUTTON_COUNT = 17;
export const AXIS_COUNT = 4;
const TRIGGERS = new Set([6, 7]);

// The room id is also its password: relays only ever see a hash of it and encrypted offers. A throwaway identity
// per tab ('none') keeps nothing in the browser, and lets two windows on one computer be two people.
export function roomConfig(roomId) {
	return { appId: APP_ID, password: roomId, identity: 'none' };
}

// 128 random bits as base64url: unguessable, and short enough for a link.
export function newRoomId() {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// A friend's pad message, checked: anything else that comes over the network is dropped (null).
export function readPadMessage(data) {
	if (!data || !Array.isArray(data.buttons) || !Array.isArray(data.axes) ||
		data.buttons.length > BUTTON_COUNT || data.axes.length > AXIS_COUNT)
		return null;
	const clamp = (value, low) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(low, value)) : 0);
	return {
		buttons: Array.from({ length: BUTTON_COUNT }, (_, index) => clamp(data.buttons[index], 0)),
		axes: Array.from({ length: AXIS_COUNT }, (_, index) => clamp(data.axes[index], -1)),
	};
}

// A friend's name as the host shows it: one line of at most 24 characters, '' when there is none.
export function readName(data) {
	return typeof data?.name === 'string' ? data.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) : '';
}

// The host's seat message, checked: the player (0 when watching) and how many can play.
export function readSeat(data) {
	const whole = (value) => (Number.isInteger(value) && value >= 0 && value <= 8 ? value : 0);
	return { player: whole(data?.player), players: whole(data?.players), fastPad: data?.fastPad === true };
}

// The first player from 1 to count that nobody plays as, or 0 when all are taken.
export function nextFreePlayer(taken, count) {
	for (let player = 1; player <= count; player++) {
		if (!taken.includes(player))
			return player;
	}
	return 0;
}

// The keyboard as a standard gamepad, by KeyboardEvent.code, in the layout of the host's Keys drawer
// (app.js DEFAULT_KEY_PAD): arrows the D-pad, I J K L the face buttons, W A S D and T F G H the sticks.
export const KEYBOARD_BUTTONS = {
	KeyK: 0, KeyL: 1, KeyJ: 2, KeyI: 3, KeyQ: 4, KeyE: 5, Digit1: 6, Digit3: 7,
	Backspace: 8, Enter: 9, Digit2: 10, Digit4: 11, ArrowUp: 12, ArrowDown: 13, ArrowLeft: 14, ArrowRight: 15,
};
export const KEYBOARD_AXES = {
	KeyA: [0, -1], KeyD: [0, 1], KeyW: [1, -1], KeyS: [1, 1], KeyF: [2, -1], KeyH: [2, 1], KeyT: [3, -1], KeyG: [3, 1],
};

// What a friend sends: their gamepad (a Gamepad, or null) and the keys they hold (KeyboardEvent.code values),
// merged. Buttons other than the triggers are 0 or 1 and the rest is rounded, so a resting stick sends nothing new.
// shortcut: a gamepad without the standard layout plays as if it had it; add a mapper like the host's Keys drawer
// if friends' pads come out scrambled.
export function padFromInputs(gamepad, keys) {
	const round = (value) => Math.round(value * 100) / 100 || 0; // || 0: no -0
	const buttons = Array.from({ length: BUTTON_COUNT }, (_, index) => {
		const button = gamepad?.buttons[index];
		if (!button)
			return 0;
		if (!TRIGGERS.has(index))
			return button.pressed ? 1 : 0;
		return round(button.pressed && !button.value ? 1 : button.value);
	});
	const axes = Array.from({ length: AXIS_COUNT }, (_, index) => round(gamepad?.axes[index] || 0));
	for (const code of keys) {
		if (code in KEYBOARD_BUTTONS) {
			buttons[KEYBOARD_BUTTONS[code]] = 1;
		} else if (code in KEYBOARD_AXES) {
			const [axis, direction] = KEYBOARD_AXES[code];
			axes[axis] = direction;
		}
	}
	return { buttons, axes };
}

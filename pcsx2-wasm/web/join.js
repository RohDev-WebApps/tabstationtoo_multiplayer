// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Rooms, a friend's side (join.html): joins the room in the link, shows the host's picture and sound, and sends
// this browser's first gamepad and the keyboard to the host as one player. No emulator runs here.

import { joinRoom } from './vendor/trystero/nostr/index.mjs';
import { ACTIONS, KEYBOARD_AXES, KEYBOARD_BUTTONS, padFromInputs, readSeat, roomConfig } from './party-common.js';

const PREF_NAME = 'pcsx2web.partyName';
const roomId = decodeURIComponent(location.hash.slice(1));
// A new invite link opened in this tab only changes the hash: start over with the new room.
window.addEventListener('hashchange', () => location.reload());
const elements = {
	form: document.getElementById('join-form'),
	name: document.getElementById('join-name'),
	video: document.getElementById('join-video'),
	status: document.getElementById('join-status'),
	keys: document.getElementById('join-keys'),
	pad: document.getElementById('join-pad'),
	bar: document.getElementById('join-bar'),
	controls: document.getElementById('join-controls'),
	full: document.getElementById('join-full'),
};
// A phone or tablet with no mouse starts on the touch pad (join.html), anything else on the keyboard help.
const TOUCH_ONLY = matchMedia('(pointer: coarse) and (hover: none)').matches;
// How far from its centre a zone (D-pad or stick) must be pressed for a direction: a share of its radius.
const ZONE_DEAD = 0.35;
const heldKeys = new Set();
// handle: Trystero's room. host: the host's peer id, known from its seat message or its picture.
const room = { handle: null, host: '', pad: null, lastSent: '' };

function say(text) {
	elements.status.textContent = text;
}

function join(event) {
	event.preventDefault();
	const name = elements.name.value.trim();
	try {
		localStorage.setItem(PREF_NAME, name);
	} catch {
		// a private window: the name is not remembered
	}
	const handle = joinRoom(roomConfig(roomId), roomId);
	room.handle = handle;
	room.pad = handle.makeAction(ACTIONS.pad);
	const hello = handle.makeAction(ACTIONS.hello);
	handle.onPeerJoin(({ peerId }) => hello.send({ name }, { target: peerId }).catch(() => {}));
	handle.makeAction(ACTIONS.seat).onMessage((data, { peerId }) => {
		if (room.host && peerId !== room.host)
			return;
		room.host = peerId;
		const { player } = readSeat(data);
		say(player ? `You play as player ${player}.` : 'All players are taken, so you watch.');
		room.lastSent = ''; // send the pad as it is now
	});
	const picture = new MediaStream();
	elements.video.srcObject = picture;
	handle.onPeerStream((stream, { peerId }) => {
		room.host ||= peerId;
		for (const track of stream.getTracks())
			picture.addTrack(track);
		lowerLatency(peerId);
		elements.video.hidden = false;
		elements.video.play().catch(() => {});
	});
	handle.onPeerLeave(({ peerId }) => {
		if (peerId === room.host)
			say('Your friend closed the room.');
	});
	handle.onError((error) => {
		if (error.code === 'relay-failed')
			say('The relays that introduce you to your friend cannot be reached. Check the connection.');
		else if (error.code === 'peer-connect-failed')
			say('Your friend’s browser cannot be reached: one of the two networks blocks direct connections.');
	});
	elements.form.hidden = true;
	elements.bar.hidden = false;
	elements.full.hidden = !document.fullscreenEnabled; // iPhone Safari offers no page full screen
	bindTouchPad();
	useTouchPad(TOUCH_ONLY && !connectedGamepad());
	say('Joining…');
	requestAnimationFrame(pollPad);
}

// Plays the picture as soon as it arrives rather than buffering it for smoothness: the friend's input waits on it.
function lowerLatency(peerId) {
	const connection = room.handle.getPeers()[peerId]?.connection;
	for (const receiver of connection?.getReceivers() ?? []) {
		try {
			if ('jitterBufferTarget' in receiver)
				receiver.jitterBufferTarget = 0;
		} catch {
			// not settable in this browser
		}
	}
}

function connectedGamepad() {
	return [...(navigator.getGamepads?.() ?? [])].find((candidate) => candidate?.connected) ?? null;
}

// Shows the touch pad, or the keyboard help for a keyboard or gamepad. Keys the pad held are let go.
function useTouchPad(on) {
	heldKeys.clear();
	for (const held of elements.pad.querySelectorAll('.held'))
		held.classList.remove('held');
	elements.pad.hidden = !on;
	elements.keys.hidden = on;
	document.body.classList.toggle('join-touch', on);
	elements.controls.setAttribute('aria-pressed', String(on));
}

function toggleFullScreen() {
	const request = document.fullscreenElement
		? document.exitFullscreen()
		: document.documentElement.requestFullscreen().then(() => screen.orientation?.lock?.('landscape'));
	request.catch(() => {}); // refused, or no orientation lock (desktop): the page still plays
}

// The touch pad holds keys from the keyboard layout (KEYBOARD_BUTTONS, KEYBOARD_AXES) while touched: a button
// its one key, a zone (D-pad or stick) the keys of the directions it is pushed towards, left right up down.
function bindTouchPad() {
	for (const button of elements.pad.querySelectorAll('[data-key]')) {
		const key = button.dataset.key;
		button.addEventListener('pointerdown', (event) => {
			event.preventDefault();
			button.setPointerCapture(event.pointerId);
			heldKeys.add(key);
			button.classList.add('held');
		});
		for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
			button.addEventListener(type, () => {
				heldKeys.delete(key);
				button.classList.remove('held');
			});
		}
	}
	for (const zone of elements.pad.querySelectorAll('.pad-zone'))
		watchZone(zone, zone.dataset.keys.split(' '));
	elements.controls.addEventListener('click', () => useTouchPad(elements.pad.hidden));
	elements.full.addEventListener('click', toggleFullScreen);
	elements.video.addEventListener('dblclick', () => document.fullscreenEnabled && toggleFullScreen());
	document.addEventListener('fullscreenchange', () => {
		const full = Boolean(document.fullscreenElement);
		document.body.classList.toggle('join-full', full);
		elements.full.setAttribute('aria-pressed', String(full));
		elements.full.textContent = full ? 'Leave full screen' : 'Full screen';
	});
	// A gamepad plugged into a phone takes over from the touch pad.
	window.addEventListener('gamepadconnected', () => useTouchPad(false));
}

function watchZone(zone, [left, right, up, down]) {
	const knob = zone.querySelector('.pad-knob');
	const hold = (x, y) => {
		for (const [key, on] of [[left, x < -ZONE_DEAD], [right, x > ZONE_DEAD], [up, y < -ZONE_DEAD], [down, y > ZONE_DEAD]]) {
			if (on)
				heldKeys.add(key);
			else
				heldKeys.delete(key);
		}
		if (knob)
			knob.style.translate = `${x * 30}% ${y * 30}%`;
	};
	const move = (event) => {
		const rect = zone.getBoundingClientRect();
		const radius = rect.width / 2;
		const x = (event.clientX - rect.left - radius) / radius;
		const y = (event.clientY - rect.top - radius) / radius;
		const length = Math.hypot(x, y);
		const scale = length > 1 ? 1 / length : 1;
		hold(x * scale, y * scale);
	};
	zone.addEventListener('pointerdown', (event) => {
		event.preventDefault();
		zone.setPointerCapture(event.pointerId);
		move(event);
	});
	zone.addEventListener('pointermove', (event) => {
		if (zone.hasPointerCapture(event.pointerId))
			move(event);
	});
	for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
		zone.addEventListener(type, () => hold(0, 0));
}

// Sends the pad when it changed. A hidden or unfocused page holds nothing, so no button stays down.
function sendPad() {
	if (!room.host)
		return;
	const live = document.visibilityState === 'visible' && document.hasFocus();
	const gamepad = live ? connectedGamepad() : null;
	const state = padFromInputs(gamepad, live ? heldKeys : []);
	const text = JSON.stringify(state);
	if (text === room.lastSent)
		return;
	room.lastSent = text;
	room.pad.send(state, { target: room.host }).catch(() => {});
}

function pollPad() {
	sendPad();
	requestAnimationFrame(pollPad);
}

window.addEventListener('keydown', (event) => {
	if (!room.handle || event.ctrlKey || event.metaKey || event.altKey)
		return;
	if (event.code in KEYBOARD_BUTTONS || event.code in KEYBOARD_AXES) {
		heldKeys.add(event.code);
		event.preventDefault();
	}
});
window.addEventListener('keyup', (event) => heldKeys.delete(event.code));
window.addEventListener('blur', () => {
	heldKeys.clear();
	sendPad();
});
document.addEventListener('visibilitychange', sendPad);
window.addEventListener('pagehide', () => room.handle?.leave().catch(() => {}));

if (!roomId) {
	say('This link has no room in it. Ask your friend for the link again.');
} else {
	elements.form.hidden = false;
	try {
		elements.name.value = localStorage.getItem(PREF_NAME) || '';
	} catch {
		// a private window
	}
	elements.form.addEventListener('submit', join);
	elements.name.focus();
}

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
};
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
	elements.keys.hidden = false;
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

// Sends the pad when it changed. A hidden or unfocused page holds nothing, so no button stays down.
function sendPad() {
	if (!room.host)
		return;
	const live = document.visibilityState === 'visible' && document.hasFocus();
	const gamepad = live ? [...(navigator.getGamepads?.() ?? [])].find((candidate) => candidate?.connected) ?? null : null;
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

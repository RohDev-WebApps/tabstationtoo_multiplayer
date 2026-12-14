// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Rooms, a friend's side (join.html): joins the room in the link, shows the host's picture and sound, and sends
// this browser's first gamepad and the keyboard to the host as one player. No emulator runs here.

import { joinRoom } from './vendor/trystero/nostr/index.mjs';
import { ACTIONS, AXIS_COUNT, BUTTON_COUNT, KEYBOARD_AXES, KEYBOARD_BUTTONS, PAD_CHANNEL, PAD_REPEAT_MS, padFromInputs, readSeat, roomConfig } from './party-common.js';

const PREF_NAME = 'pcsx2web.partyName';
// The touch pad's layout: { opacity, gap, clear, controls: { [aria-label]: { [CSS variable]: value } } }.
const PREF_LAYOUT = 'pcsx2web.padLayout';
const PORTRAIT = matchMedia('(orientation: portrait)');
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
	clear: document.getElementById('join-clear'),
	edit: document.getElementById('join-edit'),
	editor: document.getElementById('join-editor'),
	size: document.getElementById('join-size'),
	opacity: document.getElementById('join-opacity'),
	gap: document.getElementById('join-gap'),
	gapLabel: document.getElementById('join-gap-label'),
	reset: document.getElementById('join-reset'),
	done: document.getElementById('join-done'),
	menu: document.getElementById('join-menu'),
};
// A phone or tablet with no mouse starts on the touch pad (join.html), anything else on the keyboard help.
const TOUCH_ONLY = matchMedia('(pointer: coarse) and (hover: none)').matches;
// How far from its centre the D-pad must be pressed for a direction: a share of its radius.
const DPAD_DEAD = 0.2;
// tan(22.5°): a direction holds within 67.5° of its axis, so the diagonals between two get both.
const DIAGONAL = 0.414;
const heldKeys = new Set();
// The touch pad as a standard gamepad: button values and stick axes, -1 to 1.
const touch = { buttons: new Array(BUTTON_COUNT).fill(0), axes: new Array(AXIS_COUNT).fill(0) };
// handle: Trystero's room. host: the host's peer id, known from its seat message or its picture.
// fast: the fast pad channel (PAD_CHANNEL), when the host takes it; seq and lastSentAt: what it last sent.
// watching: seated as player 0 (all players taken), so only the picture shows and no pad goes out.
const room = { handle: null, host: '', pad: null, lastSent: '', fast: null, seq: 0, lastSentAt: 0, watching: false };
// The layout editor: on while editing, selected the control being sized, drag the control being moved.
const editor = { on: false, selected: null, drag: null, layout: { controls: {} } };

// keep: a problem the friend has to read stays; anything else fades after STATUS_MS.
const STATUS_MS = 4000;
let statusTimer = 0;
function say(text, { keep = false } = {}) {
	elements.status.textContent = text;
	elements.status.classList.remove('faded');
	clearTimeout(statusTimer);
	if (!keep)
		statusTimer = setTimeout(() => elements.status.classList.add('faded'), STATUS_MS);
}

// The bar, folded behind the menu button while the picture fills the screen (party.css).
function openMenu(open) {
	document.body.classList.toggle('join-menu-open', open);
	elements.menu.setAttribute('aria-expanded', String(open));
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
		const { player, fastPad } = readSeat(data);
		if (fastPad && !room.fast)
			openFastPad(peerId);
		say(player ? `You play as player ${player}.` : 'All players are taken, so you watch.');
		if (!player)
			watch();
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
			say('Your friend closed the room.', { keep: true });
	});
	handle.onError((error) => {
		if (error.code === 'relay-failed')
			say('The relays that introduce you to your friend cannot be reached. Check the connection.', { keep: true });
		else if (error.code === 'peer-connect-failed')
			say('Cannot reach your friend. Try another browser such as Chrome, or turn off this browser’s privacy shield or WebRTC blocking for this page, then open the link again.', { keep: true });
	});
	elements.form.hidden = true;
	elements.bar.hidden = false;
	elements.full.hidden = !document.fullscreenEnabled; // iPhone Safari offers no page full screen
	bindTouchPad();
	loadLayout();
	useTouchPad(TOUCH_ONLY && !connectedGamepad());
	say('Joining…', { keep: true }); // until the seat message replaces it
	requestAnimationFrame(pollPad);
}

// The fast pad channel on the host's connection; until it opens, or if it cannot, pads go as ACTIONS.pad.
function openFastPad(peerId) {
	const connection = room.handle.getPeers()[peerId]?.connection;
	if (!connection)
		return;
	try {
		const channel = connection.createDataChannel(PAD_CHANNEL.label, { negotiated: true, id: PAD_CHANNEL.id, ordered: false, maxRetransmits: 0 });
		channel.onopen = () => (room.lastSent = ''); // send the pad as it is now
		channel.onclose = () => room.fast === channel && (room.fast = null);
		room.fast = channel;
	} catch {
		// a browser without negotiated channels: the pad stays on ACTIONS.pad
	}
}

// Plays the picture as soon as it arrives rather than buffering it for smoothness: the friend's input waits on it.
function lowerLatency(peerId) {
	const connection = room.handle.getPeers()[peerId]?.connection;
	for (const receiver of connection?.getReceivers() ?? []) {
		try {
			if ('jitterBufferTarget' in receiver)
				receiver.jitterBufferTarget = 0;
			else if ('playoutDelayHint' in receiver)
				receiver.playoutDelayHint = 0; // the older name, in browsers before jitterBufferTarget
		} catch {
			// not settable in this browser
		}
	}
}

function connectedGamepad() {
	return [...(navigator.getGamepads?.() ?? [])].find((candidate) => candidate?.connected) ?? null;
}

// All players are taken: the picture alone fills the screen, with no pad, keyboard help or pad buttons.
function watch() {
	room.watching = true;
	useTouchPad(false);
	elements.controls.hidden = true;
	document.body.classList.add('join-watch');
}

// Shows the touch pad, or the keyboard help for a keyboard or gamepad. Whatever the pad held is let go.
function useTouchPad(on) {
	on &&= !room.watching;
	if (!on)
		editLayout(false);
	releaseTouchPad();
	elements.pad.hidden = !on;
	elements.keys.hidden = on;
	elements.clear.hidden = !on;
	elements.edit.hidden = !on;
	document.body.classList.toggle('join-touch', on);
	elements.controls.setAttribute('aria-pressed', String(on));
}

function releaseTouchPad() {
	heldKeys.clear();
	touch.buttons.fill(0);
	touch.axes.fill(0);
	for (const held of elements.pad.querySelectorAll('.held'))
		held.classList.remove('held');
	for (const knob of elements.pad.querySelectorAll('.pad-knob'))
		knob.style.translate = '';
}

// The CSS variables a control's place and size are in for the view showing: portrait, Clear view or landscape.
function layoutVariables() {
	if (PORTRAIT.matches)
		return ['--px', '--py', '--ps'];
	return document.body.classList.contains('join-sides') ? ['--sx', '--sy', '--ss'] : ['--x', '--y', '--s'];
}

function padControls() {
	return [...elements.pad.children];
}

function loadLayout() {
	for (const control of padControls())
		control.dataset.defaultStyle = control.getAttribute('style');
	try {
		const saved = JSON.parse(localStorage.getItem(PREF_LAYOUT) || 'null');
		if (saved && typeof saved === 'object')
			editor.layout = { ...saved, controls: saved.controls && typeof saved.controls === 'object' ? saved.controls : {} };
	} catch {
		// a private window, or a layout from an older page: the defaults
	}
	applyLayout();
}

function saveLayout() {
	try {
		localStorage.setItem(PREF_LAYOUT, JSON.stringify(editor.layout));
	} catch {
		// a private window: the layout lasts until the page closes
	}
}

// Only numbers are applied: the saved layout is this browser's own, but a style value could hold anything.
function applyLayout() {
	const { layout } = editor;
	for (const control of padControls()) {
		control.setAttribute('style', control.dataset.defaultStyle);
		for (const [name, value] of Object.entries(layout.controls[control.getAttribute('aria-label')] ?? {})) {
			if (/^--[a-z]{1,2}$/.test(name) && Number.isFinite(value))
				control.style.setProperty(name, String(value));
		}
	}
	const opacity = Number.isFinite(layout.opacity) ? layout.opacity : 0.8;
	const gap = Number.isFinite(layout.gap) ? layout.gap : 20;
	elements.pad.style.setProperty('--pad-opacity', String(opacity));
	document.body.style.setProperty('--side-gap', `${gap}vw`);
	elements.opacity.value = String(opacity);
	elements.gap.value = String(gap);
	document.body.classList.toggle('join-sides', layout.clear === true);
	elements.clear.setAttribute('aria-pressed', String(layout.clear === true));
	updateEditor();
}

function setControlVariable(control, name, value) {
	control.style.setProperty(name, String(value));
	const label = control.getAttribute('aria-label');
	editor.layout.controls[label] = { ...editor.layout.controls[label], [name]: value };
}

function toggleClearView() {
	editor.layout.clear = !document.body.classList.contains('join-sides');
	saveLayout();
	applyLayout();
}

function editLayout(on) {
	if (on === editor.on)
		return;
	editor.on = on;
	editor.drag = null;
	select(null);
	releaseTouchPad();
	sendPad();
	document.body.classList.toggle('join-edit', on);
	elements.editor.hidden = !on;
	if (!on)
		saveLayout();
	updateEditor();
}

function select(control) {
	editor.selected?.classList.remove('pad-selected');
	editor.selected = control;
	control?.classList.add('pad-selected');
	updateEditor();
}

// The sliders show the selected control's size and the side gap, in the view showing.
function updateEditor() {
	const [, , sizeName] = layoutVariables();
	const control = editor.selected;
	elements.size.disabled = !control;
	if (control)
		elements.size.value = getComputedStyle(control).getPropertyValue(sizeName).trim();
	elements.gapLabel.hidden = PORTRAIT.matches || !document.body.classList.contains('join-sides');
}

// In the editor a control follows the finger that drags it, as a fraction of the pad's box, and is selected.
function bindEditor() {
	for (const control of padControls()) {
		control.addEventListener('pointerdown', (event) => {
			if (!editor.on)
				return;
			event.preventDefault();
			control.setPointerCapture(event.pointerId);
			select(control);
			const [xName, yName] = layoutVariables();
			const style = getComputedStyle(control);
			editor.drag = { control, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
				x: Number(style.getPropertyValue(xName)), y: Number(style.getPropertyValue(yName)) };
		});
		control.addEventListener('pointermove', (event) => {
			const { drag } = editor;
			if (!editor.on || drag?.control !== control || drag.pointerId !== event.pointerId)
				return;
			const box = elements.pad.getBoundingClientRect();
			const [xName, yName] = layoutVariables();
			const round = (value) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
			setControlVariable(control, xName, round(drag.x + (event.clientX - drag.startX) / box.width));
			setControlVariable(control, yName, round(drag.y + (event.clientY - drag.startY) / box.height));
		});
		for (const type of ['pointerup', 'pointercancel'])
			control.addEventListener(type, () => {
				if (editor.drag?.control === control)
					editor.drag = null;
			});
	}
	elements.size.addEventListener('input', () => {
		if (editor.selected)
			setControlVariable(editor.selected, layoutVariables()[2], Number(elements.size.value));
	});
	elements.opacity.addEventListener('input', () => {
		editor.layout.opacity = Number(elements.opacity.value);
		elements.pad.style.setProperty('--pad-opacity', elements.opacity.value);
	});
	elements.gap.addEventListener('input', () => {
		editor.layout.gap = Number(elements.gap.value);
		document.body.style.setProperty('--side-gap', `${elements.gap.value}vw`);
	});
	elements.reset.addEventListener('click', () => {
		editor.layout = { clear: editor.layout.clear, controls: {} };
		saveLayout();
		applyLayout();
	});
	elements.done.addEventListener('click', () => editLayout(false));
	elements.edit.addEventListener('click', () => editLayout(!editor.on));
	elements.clear.addEventListener('click', toggleClearView);
	PORTRAIT.addEventListener('change', () => select(null));
}

function toggleFullScreen() {
	const request = document.fullscreenElement
		? document.exitFullscreen()
		: document.documentElement.requestFullscreen().then(() => screen.orientation?.lock?.('landscape'));
	request.catch(() => {}); // refused, or no orientation lock (desktop): the page still plays
}

// Each control follows its own finger (pointer capture), so several can be held at once.
function bindTouchPad() {
	const press = (element, handler) => {
		element.addEventListener('pointerdown', (event) => {
			if (editor.on)
				return; // the editor moves it instead (bindEditor)
			event.preventDefault();
			element.setPointerCapture(event.pointerId);
			handler(event);
			sendPad(); // now, not at the next frame: a press or release is what the friend waits on
		});
		element.addEventListener('pointermove', (event) => {
			if (!editor.on && element.hasPointerCapture(event.pointerId)) {
				handler(event);
				sendPad(); // a stick moved goes now too, not at the next frame
			}
		});
		for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
			element.addEventListener(type, () => {
				if (editor.on)
					return;
				handler(null);
				sendPad();
			});
	};
	for (const button of elements.pad.querySelectorAll('.pad-button')) {
		const index = Number(button.dataset.button);
		press(button, (event) => {
			touch.buttons[index] = event ? 1 : 0;
			button.classList.toggle('held', Boolean(event));
		});
	}
	const dpad = elements.pad.querySelector('.pad-dpad');
	const arms = [...dpad.querySelectorAll('.pad-arm')]; // up, down, left, right
	press(dpad, (event) => {
		const [x, y] = event ? fromCentre(dpad, event) : [0, 0];
		const far = Math.hypot(x, y) > DPAD_DEAD;
		const held = [y < 0 && -y >= Math.abs(x) * DIAGONAL, y > 0 && y >= Math.abs(x) * DIAGONAL,
			x < 0 && -x >= Math.abs(y) * DIAGONAL, x > 0 && x >= Math.abs(y) * DIAGONAL];
		arms.forEach((arm, index) => {
			touch.buttons[Number(arm.dataset.button)] = far && held[index] ? 1 : 0;
			arm.classList.toggle('held', far && held[index]);
		});
	});
	for (const stick of elements.pad.querySelectorAll('.pad-stick')) {
		const [axisX, axisY] = stick.dataset.axes.split(' ').map(Number);
		const knob = stick.querySelector('.pad-knob');
		press(stick, (event) => {
			let [x, y] = event ? fromCentre(stick, event) : [0, 0];
			const length = Math.hypot(x, y);
			if (length > 1)
				[x, y] = [x / length, y / length];
			touch.axes[axisX] = x;
			touch.axes[axisY] = y;
			knob.style.translate = `${x * 50}% ${y * 50}%`;
		});
	}
	bindEditor();
	elements.menu.addEventListener('click', () => openMenu(!document.body.classList.contains('join-menu-open')));
	elements.bar.addEventListener('click', (event) => event.target.closest('button') && openMenu(false));
	// A touch anywhere else folds it again; capture, since the touch pad's controls keep their own touches.
	document.addEventListener('pointerdown', (event) => {
		if (!elements.menu.contains(event.target) && !elements.bar.contains(event.target))
			openMenu(false);
	}, true);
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

// Where a pointer is on a round control, from its centre: -1 to 1 across its radius, y down.
function fromCentre(element, event) {
	const rect = element.getBoundingClientRect();
	const radius = rect.width / 2;
	return [(event.clientX - rect.left - radius) / radius, (event.clientY - rect.top - radius) / radius];
}

// The touch pad as the Gamepad API gives a pad, for padFromInputs.
function touchGamepad() {
	return { buttons: touch.buttons.map((value) => ({ pressed: value > 0, value })), axes: touch.axes };
}

// Sends the pad when it changed. A hidden or unfocused page holds nothing, so no button stays down.
function sendPad() {
	if (!room.host || room.watching)
		return;
	const live = document.visibilityState === 'visible' && document.hasFocus();
	// The touch pad needs no focus: a tap on it is the page being used.
	let gamepad = live ? connectedGamepad() : null;
	if (!elements.pad.hidden && document.visibilityState === 'visible')
		gamepad ??= touchGamepad();
	const state = padFromInputs(gamepad, live ? heldKeys : []);
	const text = JSON.stringify(state);
	const fast = room.fast?.readyState === 'open' ? room.fast : null;
	const now = performance.now();
	if (text === room.lastSent && !(fast && now - room.lastSentAt >= PAD_REPEAT_MS))
		return;
	room.lastSent = text;
	room.lastSentAt = now;
	if (fast) {
		try {
			fast.send(JSON.stringify({ seq: ++room.seq, ...state }));
			return;
		} catch {
			// closing: this one goes the reliable way
		}
	}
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
		sendPad();
	}
});
window.addEventListener('keyup', (event) => {
	heldKeys.delete(event.code);
	sendPad();
});
window.addEventListener('blur', () => {
	heldKeys.clear();
	sendPad();
});
document.addEventListener('visibilitychange', sendPad);
window.addEventListener('pagehide', () => room.handle?.leave().catch(() => {}));

if (!roomId) {
	say('This link has no room in it. Ask your friend for the link again.', { keep: true });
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

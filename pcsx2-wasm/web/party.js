// SPDX-FileCopyrightText: 2002-2026 PCSX2 Dev Team
// SPDX-License-Identifier: GPL-3.0+

// Rooms, the host's side. PARTY on the remote opens a room; friends join from its link (join.html), get this page's
// picture and sound, and play as the players this computer leaves free (app.js, window.PCSX2WebParty). Peers meet
// through public Nostr relays (Trystero, vendor/trystero); after that everything goes browser to browser.

import { joinRoom } from './vendor/trystero/nostr/index.mjs';
import { ACTIONS, newRoomId, nextFreePlayer, readName, readPadMessage, roomConfig } from './party-common.js';

const party = window.PCSX2WebParty;
const elements = {
	button: document.getElementById('btn-party'),
	dot: document.getElementById('party-dot'),
	menu: document.getElementById('party-menu'),
	status: document.getElementById('party-status'),
	closedItems: document.getElementById('party-closed'),
	openItems: document.getElementById('party-open-items'),
	openButton: document.getElementById('party-open'),
	closeButton: document.getElementById('party-close'),
	link: document.getElementById('party-link'),
	copyButton: document.getElementById('party-copy'),
	list: document.getElementById('party-list'),
	playersChoice: [...document.querySelectorAll('input[name="party-players"]')],
	playersNote: document.getElementById('party-players-note'),
};

const ERRORS = {
	'relay-failed': 'The relays that introduce friends cannot be reached. Check the connection.',
	'peer-connect-failed': 'A friend could not connect: one of the two networks blocks direct connections.',
	'handshake-failed': 'A friend could not connect. They can open the link again.',
};

// handle: Trystero's room. guests: peer id -> { name, player }, player 0 when all are taken (watching).
// note: the last problem, shown until the room opens or closes.
const room = { handle: null, id: '', guests: new Map(), timer: 0, note: '' };
// What every friend gets: the picture, a track captured from the canvas, and the sound, the PS2's worklet node
// (before the volume, so the host's volume and mute stay theirs) into a stream destination.
const media = { canvas: null, video: null, videoStream: null, sound: null, destination: null };

function takenPlayers() {
	return [...party.localPlayers(), ...[...room.guests.values()].map((guest) => guest.player)];
}

function openRoom() {
	room.id = newRoomId();
	room.note = '';
	const handle = joinRoom(roomConfig(room.id), room.id);
	room.handle = handle;
	const seat = handle.makeAction(ACTIONS.seat);
	handle.makeAction(ACTIONS.hello).onMessage((data, { peerId }) => {
		const guest = room.guests.get(peerId);
		if (guest) {
			guest.name = readName(data);
			render();
		}
	});
	handle.makeAction(ACTIONS.pad).onMessage((data, { peerId }) => {
		const guest = room.guests.get(peerId);
		const pad = readPadMessage(data);
		if (guest && guest.player && pad)
			party.setRemotePad(peerId, guest.player, pad);
	});
	handle.onPeerJoin(({ peerId }) => {
		const guest = { name: '', player: nextFreePlayer(takenPlayers(), party.players()) };
		room.guests.set(peerId, guest);
		seat.send({ player: guest.player, players: party.players() }, { target: peerId }).catch(() => {});
		shareMedia(peerId);
		render();
	});
	handle.onPeerLeave(({ peerId }) => {
		party.dropRemotePad(peerId);
		room.guests.delete(peerId);
		render();
	});
	handle.onError((error) => {
		room.note = ERRORS[error.code] || room.note;
		render();
	});
	room.timer = setInterval(refreshMedia, 1000);
	render();
}

function closeRoom() {
	clearInterval(room.timer);
	for (const peerId of room.guests.keys())
		party.dropRemotePad(peerId);
	room.guests.clear();
	room.handle.leave().catch(() => {});
	Object.assign(room, { handle: null, id: '', note: '' });
	media.video?.stop();
	media.sound?.node.disconnect(media.destination);
	Object.assign(media, { canvas: null, video: null, videoStream: null, sound: null, destination: null });
	render();
}

// The canvas can change (app.js makes a fresh one when the GS gives up WebGPU) and the sound only exists once the
// PS2 has played, so this runs every second while the room is open.
function refreshMedia() {
	const canvas = party.canvas();
	if (canvas !== media.canvas) {
		const [video] = canvas.captureStream(60).getVideoTracks();
		video.contentHint = 'motion'; // a short connection keeps the frame rate and loses detail
		if (media.video) {
			room.handle.replaceTrack(media.video, video).catch(() => {});
			media.video.stop();
		}
		Object.assign(media, { canvas, video, videoStream: new MediaStream([video]) });
	}
	const sound = party.sound();
	if (sound && !media.sound) {
		media.sound = sound;
		media.destination = sound.context.createMediaStreamDestination();
		sound.node.connect(media.destination);
		for (const peerId of room.guests.keys())
			room.handle.addStream(media.destination.stream, { target: peerId }).catch(() => {});
	}
}

function shareMedia(peerId) {
	refreshMedia();
	room.handle.addStream(media.videoStream, { target: peerId }).catch(() => {});
	if (media.destination)
		room.handle.addStream(media.destination.stream, { target: peerId }).catch(() => {});
}

function render() {
	const open = !!room.handle;
	const friends = room.guests.size;
	elements.closedItems.hidden = open;
	elements.openItems.hidden = !open;
	elements.dot.hidden = !open;
	elements.button.setAttribute('aria-label', open ? `Play with friends: room open, ${friends} joined` : 'Play with friends');
	elements.status.textContent = room.note || (!open ? 'No room open' : !friends ? 'Waiting for friends' :
		`${friends} ${friends === 1 ? 'friend' : 'friends'} joined`);
	if (open) {
		elements.link.value = new URL(`join.html#${room.id}`, location.href).href;
		const rows = [
			...party.localPlayers().map((player) => ({ player, name: 'This computer' })),
			...[...room.guests.values()].map((guest) => ({ player: guest.player, name: guest.name || 'A friend' })),
		].sort((first, second) => (first.player || 9) - (second.player || 9));
		elements.list.replaceChildren(...rows.map(({ player, name }) => {
			const item = document.createElement('li');
			item.textContent = player ? `Player ${player}: ${name}` : `Watching: ${name}`;
			return item;
		}));
	}
	// The core reads its multitaps when the page loads, so a new choice reloads it: never while the PS2 runs.
	const running = ['starting', 'running'].includes(party.state());
	const choice = party.playersChoice();
	for (const radio of elements.playersChoice) {
		radio.checked = Number(radio.value) === choice;
		radio.disabled = open || running;
	}
	elements.playersNote.textContent = open ? 'Close the room to change.' : running ? 'Stop the PS2 to change.' :
		party.players() < choice ? 'This build of the emulator takes two pads.' : 'For games that take a multitap. Reloads the page.';
}

// Opens upward from PARTY, like the remote's other menus (app.js placeGfxMenu).
function placeMenu() {
	const rect = elements.button.getBoundingClientRect();
	const width = Math.min(320, window.innerWidth - 32);
	const right = Math.max(16, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 16));
	elements.menu.style.right = `${Math.round(right)}px`;
	elements.menu.style.bottom = `${Math.round(Math.max(8, window.innerHeight - rect.top + 8))}px`;
}

function wire() {
	elements.openButton.addEventListener('click', () => {
		openRoom();
		elements.copyButton.focus({ preventScroll: true });
	});
	elements.closeButton.addEventListener('click', () => {
		closeRoom();
		elements.openButton.focus({ preventScroll: true });
	});
	elements.copyButton.addEventListener('click', () => {
		navigator.clipboard.writeText(elements.link.value).then(
			() => { elements.status.textContent = 'Link copied'; },
			() => elements.link.select());
	});
	for (const radio of elements.playersChoice) {
		radio.addEventListener('change', () => {
			party.setPlayersChoice(Number(radio.value));
			location.reload();
		});
	}
	elements.menu.addEventListener('beforetoggle', (event) => {
		if (event.newState === 'open') {
			render();
			placeMenu();
		}
	});
	elements.menu.addEventListener('toggle', (event) => {
		const open = event.newState === 'open';
		elements.button.setAttribute('aria-expanded', String(open));
		const active = document.activeElement;
		if (open)
			(room.handle ? elements.copyButton : elements.openButton).focus({ preventScroll: true });
		else if (!active || active === document.body || elements.menu.contains(active))
			elements.button.focus({ preventScroll: true });
	});
	elements.menu.addEventListener('focusout', (event) => {
		const to = event.relatedTarget;
		if (to && !elements.menu.contains(to) && to !== elements.button)
			elements.menu.hidePopover();
	});
	window.addEventListener('pagehide', () => room.handle?.leave().catch(() => {}));
	render();
}

if (party)
	wire();

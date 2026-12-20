# Changelog

All notable changes to this module. Versions follow `module.json`; each release has a matching `vX.Y.Z` tag.

## 0.3.1 - 2026-12-20

- Online rooms: added Opus stream decoding (`batch16`, `seq16`, and raw) via WebCodecs `AudioDecoder` with smooth packet-loss concealment, while keeping legacy PCM16 support.
- Online rooms: added a lazy-loaded WASM `opus-decoder` fallback so Opus works on plain HTTP LAN origins where WebCodecs is disabled by browsers.
- Online rooms: added `?room=<roomId>` to the guest WebSocket URL so players connect to the right shard on multi-worker servers.
- Online rooms: passed `iconToken` from `control.snapshot` when fetching category icons for controlling players.
- Online rooms: reported rejected `4403` origins as a connection error instead of "Removed", and fell back to `https://rooms.audioforge.app` when the Rooms server field is left blank.
- Control panel: when disconnected without an API key, the GM sees a setup hint with Foundry's origin for Audio Forge's **Allowed origins** setting (or API key setup).

## 0.3.0 - 2026-11-20

- Players can join a room when Foundry is opened over plain http on the local network (the session id no longer needs `crypto.randomUUID`, which browsers only offer on HTTPS).
- Online room roles: with an Audio Forge that offers them, the GM can give each player roles (for example an instrument player who only controls the music of one library). The room window shows how each player may use Audio Forge (listens, full control or roles) and has a role picker per player. Players with roles see only what their roles allow: the other categories, section buttons, Stop all and saved states are hidden.
- Several libraries: the panel lists the categories of every active library, grouped by library, for the GM and for players. With a compatible Audio Forge the GM switches libraries on and off with checkboxes instead of the single library select; older versions keep the select.
- Every Music and Ambiance category has its own small volume slider in the panel.
- Online room: with an Audio Forge that can resume rooms, opening the room resumes the previous one when it is still available (players keep their roles), and the room closes recoverably when the last player leaves. The room window offers **Resume room** or **Start a new room** when a previous room can be resumed. Closing the room by hand still closes it for good.
- Roles window for the GM (**Manage roles** in the room window and in the panel header, with an Audio Forge that has roles): create, edit and delete roles with whole layers, libraries and individual categories, then give them to players in the room window.
- Online room: a player whose page is served over HTTPS and whose rooms server is plain http (not on this computer) is now told that the browser blocks the connection, instead of staying on Connecting. A rooms server that cannot be reached shows its address after a few failed attempts, and the Rooms server setting explains the HTTPS rule.

- Audio Forge now has its own button in the scene controls, for the GM and for players, instead of sitting inside the sound controls (GM) or the token controls (players). It opens the panel (GM) or the room window (players) without changing the layer you are working on.
- Echo tiles in the panel (yours and the one players with control see) show a bar in the category color that fills the tile from the left over the echo's length and is then wiped out left to right as in the app, stacking when echoes of a category overlap, and light up while one plays. Tiles also flash when pressed. Needs an Audio Forge that reports its playing echoes.
- Online room: with Audio Forge 1.6 or newer (Local API 3) the GM can let players control Audio Forge from the room. Each player and each other guest has a control button next to the remove button, and **Who can control Audio Forge** (only me or everyone) switches who may control it for the room that is open. Every new room starts at only me. A player who has been given control gets an **Open controls** button in their room window: the same panel as the GM's (library, Music, Ambiance, Echoes, saved states, stop all), without the room, scene, AI Director and profile tools. It disappears as soon as control is taken away.

## 0.2.3 - 2026-11-01

- The Audio Forge scene control button keeps the normal button look (it was reduced to a bare glyph), and its icon is larger.
- AI Director: when Audio Forge 1.5.18 or newer offers it and it is switched on in the app, the panel gets a section to start and stop it, choose what it listens to (your browser microphone, which follows Foundry's call by default, or Audio Forge's own input device), and read what it heard and did. Nothing is shown or requested with older versions.

## 0.2.2 - 2026-10-25

- Online rooms: the room opens when the first player connects and closes a minute after the last listener leaves, including guests who joined with the link. A room you open yourself is never closed for you, and one you close by hand stays closed until everyone has left once.
- The panel and the profile editor list the categories enabled for the anvil in the app, so a disabled category no longer shows. A category that is also an echo (such as Ghost) shows in both lists.
- Online rooms recover when Audio Forge is closed and reopened: the dead room is closed for the players and a new one opens, which they join on their own.
- Download link to Audio Forge in the panel and the room window while it is not connected, and a short note with the link in the player's room window.

## 0.2.1 - 2026-10-25

- Online rooms: Audio Forge opens an online room when it connects (a setting turns that off), and players join automatically and listen inside Foundry. The GM sees who is in and who was turned away because the room is full (with a reminder that subscribing to Audio Forge removes the limit), and can remove players or connect them on demand. With an older Audio Forge the room still opens and plays, but the player list and removal are not available.
- The panel and the scene and combat profile editor list only categories that can be played (those with tracks).
- The control panel scrolls when it is taller than the window.
- Translations of the online room and its settings: French, Italian, Dutch, German, Spanish and Brazilian Portuguese.

## 0.1.3 - 2026-10-25

- Translations: French, Italian, Dutch, German, Spanish and Brazilian Portuguese.

## 0.1.2 - 2026-10-25

First public release.

- GM control panel: play, pause, stop and next per section, volumes, category toggles, echoes, saved states and library switching. Open it from the sound controls, a macro, or `Alt+A`.
- Scene audio: attach a profile to a scene that restores a saved Audio Forge state or picks music and ambiance. It runs when the scene is activated or on demand.
- Combat audio: profiles for combat start and combat end.
- Macro API at `game.modules.get("audioforge").api`, plus the `audioforge.connection` and `audioforge.state` hooks.
- Connects to Audio Forge's Local API over WebSocket with automatic reconnect. Only GM clients connect.
- Requires Foundry VTT v13 or newer. Tested on v14.

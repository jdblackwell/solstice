# Solstice

Chess, in the light of the year. The board keeps the northern seasons: spring from March, summer from June, autumn from September, and winter from December. You can step into another season without waiting for it.

Live static build: https://solstice-chess.pages.dev

<p>
  <img src="screenshots/spring.jpg" alt="Spring" width="49%">
  <img src="screenshots/summer.jpg" alt="Summer" width="49%">
</p>
<p>
  <img src="screenshots/autumn.jpg" alt="Autumn" width="49%">
  <img src="screenshots/winter.jpg" alt="Winter" width="49%">
</p>

## Running locally

```bash
python3 server/coach_server.py
```

Then open http://localhost:8734. Opening the files directly will not load the game.

`server/coach_server.py` uses Python's standard library only and runs with no API key required (you can also serve the static files with `python3 -m http.server 8734`). If you want Grok-written explanations in Coach mode, set `XAI_API_KEY` in your environment before starting `coach_server.py`; without it, Coach mode falls back to built-in notes generated from Stockfish's analysis.

## Install as an app

Solstice can be installed like an app: in Safari or Chrome on the Mac, use **File → Add to Dock**; on iPhone/iPad use **Share → Add to Home Screen**, and on Android use **Install app** / **Add to Home screen** from the browser menu.
After the first load, the game and the Stockfish coach keep working offline.

## Playing & Coach mode

Play two people at one board, or start a game as White or Black and the computer answers. Against the computer, choose an experience from beginner (under 1200) through senior master (2400 and up). Castling, en passant, promotion, and the usual draws are all played. A finished game is kept in the journal, where you can open it and replay it move by move.

Press **C** (or click **Coach**) to toggle Coach mode ("Following the match"), which runs Stockfish 19 locally in your browser to evaluate positions, highlight better lines, and offer a three-step hint ladder (**H**) plus an end-of-game recap.

| Key | Action |
| --- | --- |
| Drag or click | Move a piece |
| Arrows, Enter | Move from the keyboard |
| C | Toggle Coach mode (Follow the match) |
| H | Hint ladder (in Coach Guide mode) |
| N | New game |
| U or Ctrl+Z | Undo |
| F | Flip the board |
| M | Sound |
| J | Journal |
| Left and Right | Step through a reviewed game |
| 1–4 | Spring, summer, autumn, winter |
| 0 | Follow the date |
| ? | Show the keys |
| Esc | Cancel |

The four paintings live in `assets/`. The pieces are drawn in the page, so they stay sharp and take on the season’s metal.

## Credits & License

Solstice is licensed under the **GNU General Public License v3.0** — see [LICENSE](LICENSE).

Coach mode bundles the single-threaded lite WebAssembly build of **Stockfish 19** (`stockfish@19.0.0`) in `vendor/stockfish/`, which is licensed under GPL-3.0 (see [vendor/stockfish/Copying.txt](vendor/stockfish/Copying.txt)). Corresponding upstream source code is available at:
- Stockfish engine: https://github.com/official-stockfish/Stockfish
- WebAssembly build (`stockfish.js`): https://github.com/nmrugg/stockfish.js

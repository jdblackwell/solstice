// Illegal-move hints: shake, red flash and the short notes on the board.
// On by default only in beginner games against the computer. Everywhere else
// (other levels, two players on one board, online games) the player turns them
// on with the "Illegal-move hints" setting, which is off by default.

export const HINTS_KEY = 'solstice-move-hints';

// The lowest level, named "Beginner" (Under 1200): "Still learning the rules".
export const BEGINNER_LEVELS = ['e'];

export function readHintsSetting(storage) {
  try {
    return storage.getItem(HINTS_KEY) === 'on';
  } catch {
    return false;
  }
}

export function writeHintsSetting(storage, on) {
  try {
    storage.setItem(HINTS_KEY, on ? 'on' : 'off');
  } catch {
    /* storage unavailable: the choice lasts for this visit only */
  }
}

// game: { online, human, level }. human is 'w' | 'b' against the computer, or null for two players.
export function isBeginnerGame(game) {
  if (!game || game.online) return false;
  if (game.human !== 'w' && game.human !== 'b') return false;
  return BEGINNER_LEVELS.includes(game.level);
}

export function illegalHintsEnabled(settingOn, game) {
  return !!settingOn || isBeginnerGame(game);
}

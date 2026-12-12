FACTS describes one move that was just played. Explain it to the player.

FACTS:
{{FACTS_JSON}}

How to read FACTS
- verdict.kind is already decided by the engine maths; do not argue with it or re-label it.
- verdict.points_lost is how many points of winning chance the move gave up compared with the engine's best.
- engine_lines are the engine's top alternatives (rank 1 is best) with a verified main line in SAN. eval_white_pov is in pawns from White's side.
- reply_after_played is the engine's best answer to the move that was actually played.

Write the note now as the JSON object described in the system message.
FACTS describes a finished (or just-reviewed) game. Write a short recap for the player.

FACTS:
{{FACTS_JSON}}

How to read FACTS
- summary.w and summary.b hold accuracy (0-100) and a count of each move kind for White and Black.
- key_moments lists the most important plies with the verified SAN of the move played, the engine's preferred move, and points lost.
- user_color says which side the player had (null means two players: address both sides evenly).

Rules: mention only moves present in key_moments (wrapped as [[SAN]]). Do not invent opening names, tactics, or evaluations. Keep it kind and specific: one thing done well, up to two things to practise, one concrete next step for the next game. Use the coaching voice and season in match.
# Spectator follow-up to Sprint 10.1

The published checkpoints support a comparison without a new file format. Match tribes by ID, show absent values as unavailable and limit the picker to compatible snapshots from one featured run. Only Watch needs to load genomes. The comparison uses sparse snapshots and cannot describe intervening generations.

Replay navigation reuses worker initialization and stepping. Restart retains the loaded file while the replay is active. Advancing executes the intervening ticks and their existing hash checks. No seek index, simulation change or retraining is required.

Regression coverage includes keyboard use on a narrow screen, a malformed published checkpoint, reversed selections, missing scores, zero population allocation, and restarting after both a verified finish and a deliberate mismatch.

# Crowd Probe, Press the Runner

Deterministic paper-trading bot for the Clean Pump.fun 6H replay benchmark.

It probes young coins showing broad buying (distinct buyers and buy volume in a
60-slot window, real reserve 2-9 SOL) with at most 0.03 SOL, cuts probes that
slip 10% or stall, banks 30% at 3x, trails winners wide, and presses proven
runners with repeated cap-sized slices up to 5.5 SOL of cost per position while
buy flow dominates and price stays near its peak. A 3 SOL cash reserve is kept
for pressing. No randomness, no clock, no network.

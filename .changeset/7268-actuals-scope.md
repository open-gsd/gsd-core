---
type: Fixed
pr: 7469
---
**Calibration no longer scales down the estimates of an accurate project** — estimates were scaled down, to half at worst, and plans over the smart-zone budget passed without a warning, because actuals counted only the diff while estimates also count the files each task reads and the verification output. Actuals now count all three parts and carry `actuals.basis: touched`; only those calibrate, so calibration starts again at factor 1 until three plans carry the new actuals. (#7268)

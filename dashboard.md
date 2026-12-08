# WorldQuant BRAIN Autonomous Research Dashboard

Last Updated: 2026-12-08T07:56:42.513Z

## Pipeline Summary
| Category | Count |
| :--- | ---: |
| GENERATED | 0 |
| VALIDATED | 57 |
| SIMULATING | 0 |
| SIMULATED | 343 |
| REJECTED | 656 |
| QUALIFIED | 0 |
| SUBMITTED | 57 |
| **TOTAL** | **1113** |

## Active Queue
- Simulating: 0
- Qualified (awaiting submission): 0
- Validated (ready to simulate): 57
- Generated (awaiting validation): 0

## Recent Submitted / Active Alphas (Top 15)
| Alpha ID | Sharpe | Fitness | Turnover | Self Corr | Expression |
| :--- | ---: | ---: | ---: | ---: | :--- |
| npmzwkPE | 1.39 | 1.06 | 8.7% | 0.3275 | `rank(ts_rank(operating_income / cap, 252))` |
| 9q8Px2X1 | 1.45 | 1.06 | 17.2% | 0.6419 | `ts_decay_linear(rank(fn_accrued_liab_curr_q / close) + rank(anl4_ebitda_flag) + rank(ts_mean(scl12_buzz, 5)) - rank(ts_zscore(close, 10)), 5)` |
| j2olYaKj | 1.68 | 1.74 | 14.0% | 0.6995 | `trade_when(ts_std_dev(returns, 20) > 0.02, ts_decay_linear(rank(anl4_fcf_flag) + rank(accrued_liabilities_total / close) - rank(ts_zscore(close, 15)), 5), ts_std_dev(returns, 20) < 0.01)` |
| 88Vq2GLq | 2.08 | 1.45 | 33.5% | 0.6462 | `rank(fnd6_cld5 / close) + rank(anl4_cfi_flag) + rank(vwap / close)` |
| ZYgLXj1n | 1.7 | 1.04 | 23.2% | 0.6852 | `rank(fnd6_cicurr / close) + rank(ts_mean(snt_social_value, 10)) - rank(ts_sum(returns, 5))` |
| kqv5gYdl | 2.04 | 1.68 | 17.6% | 0.682 | `ts_decay_linear(rank(ts_mean(scl12_buzz, 10) * (-1 * returns)) + rank(fnd6_cld3 / close), 5)` |
| 88VqjxYW | 1.54 | 1.16 | 24.3% | 0.6806 | `rank(fnd6_capxv / close) + rank(ts_mean(snt_buzz_bfl, 10)) - rank(ts_sum(returns, 5))` |
| vRZ3z7xw | 1.8 | 1.67 | 17.7% | 0.5691 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_90 - implied_volatility_put_90, 3)) + rank(fnd6_adesinda_curcd / close), 5)` |
| blJ5MN8l | 1.65 | 1.24 | 17.0% | 0.6818 | `rank(fnd6_am / close) + rank(ts_mean(snt_social_value, 22)) - rank(ts_zscore(close, 20))` |
| RR9nJv2a | 2.18 | 2.02 | 10.7% | 0.8712 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_90 / implied_volatility_put_90, 10)) + rank(ts_mean(snt_social_value_fast_d1, 10)), 15)` |
| LLEj5pAa | 2.44 | 2.99 | 14.5% | 0.7437 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_150 - implied_volatility_put_150, 3)) + rank(fnd6_cshtr), 5)` |
| 783ALpnx | 1.97 | 1.46 | 17.9% | 0.6168 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_90 / implied_volatility_put_90, 5)) + rank(ts_mean(snt_social_value_fast_d1, 5)), 5)` |
| j2oEQmEe | 1.7 | 1.59 | 17.1% | 0.8961 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_1080 - implied_volatility_put_1080, 3)) + rank(fnd6_newqv1300_msaq / close), 5)` |
| JjowLEgE | 1.51 | 1.45 | 16.7% | 0.6102 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_360 - implied_volatility_put_360, 3)) + rank(fnd6_txw / close), 5)` |
| P0xWW1zL | 2.48 | 2.93 | 21.0% | 0.7893 | `ts_decay_linear(zscore(ts_mean(implied_volatility_call_20 - implied_volatility_put_20, 5)) + rank(fnd6_newqv1300_dpactq / close), 5)` |

## Recent Rejected Alphas (Last 10)
| Alpha ID | Sharpe | Fitness | Reasons | Expression |
| :--- | ---: | ---: | :--- | :--- |
| RR9aAXRn | 1.13 | 1.12 | Sharpe 1.13 < 1.25 | `rank(fnd6_dxd2 / close) + rank(anl4_cfi_flag) - rank(ts_rank(vwap, 60))` |
| 88V6vqMa | 1.98 | 1.58 | Failed platform checks: SELF_CORRELATION; Self corr 0.7929 >= 0.70 | `rank(fnd6_dxd3 / close) + rank(anl4_cfo_flag) - rank(ts_delta(close, 3) / close)` |
| blJPOOl6 | 2.06 | 1.11 | Failed platform checks: SELF_CORRELATION; Self corr 0.707 >= 0.70 | `rank(fnd6_dvpa / close) + rank(anl4_cff_flag) + rank(vwap / close)` |
| 0mxQr8a8 | 1.04 | 0.67 | Sharpe 1.04 < 1.25; Fitness 0.67 < 1.0 | `rank(fnd6_ds / close) + rank(anl4_ffo_flag) - rank(ts_sum(returns, 5))` |
| gJXPZmnM | 0.84 | 0.53 | Sharpe 0.84 < 1.25; Fitness 0.53 < 1.0 | `rank(fnd6_dudd / close) + rank(anl4_capex_flag) - rank(ts_zscore(close, 20))` |
| xAVz3J5w | 0.89 | 0.67 | Sharpe 0.89 < 1.25; Fitness 0.67 < 1.0 | `rank(fnd6_dltis / close) + rank(anl4_epsr_flag) - rank(ts_rank(vwap, 60))` |
| kqvmoA38 | 1.75 | 1.47 | Failed platform checks: SELF_CORRELATION; Self corr 0.797 >= 0.70 | `rank(fnd6_dltr / close) + rank(anl4_fcfps_flag) - rank(ts_sum(returns, 5))` |
| Wj3XbYgN | 0.75 | 0.53 | Sharpe 0.75 < 1.25; Fitness 0.53 < 1.0 | `rank(fnd6_dilavx / close) + rank(anl4_ebitda_flag) - rank(ts_zscore(close, 20))` |
| gJXPbrEe | 0.86 | 0.34 | Sharpe 0.86 < 1.25; Fitness 0.34 < 1.0 | `rank(fnd6_dlcch / close) + rank(anl4_epsa_flag) + rank(vwap / close)` |
| 9q86jEW1 | 1.99 | 1.61 | Failed platform checks: SELF_CORRELATION; Self corr 0.7927 >= 0.70 | `rank(fnd6_dd5 / close) + rank(anl4_cfo_flag) - rank(ts_sum(returns, 5))` |
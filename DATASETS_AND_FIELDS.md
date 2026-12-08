# DATASETS & VERIFIED FIELDS CHEATSHEET
> **Zero-Hallucination Reference for WorldQuant BRAIN**
> Use only verified fields. Do NOT guess field names. Run `await FIELDS('dataset_id')` in the console to inspect any new dataset.

---

## 1. Valid Simulation Settings by Region

| Region | Primary Universes | Supported Delays | Recommended Neutralizations | Notes |
|---|---|---|---|---|
| **USA** | TOP3000, TOP2000, TOP1000, TOP500 | 1, 0 | STATISTICAL, REVERSION_AND_MOMENTUM, CROWDING, SLOW_AND_FAST, INDUSTRY, SUBINDUSTRY | Largest universe, deep data coverage |
| **GLB** | TOP3000, MINVOL1M, MINVOL10M, TOPDIV3000 | 1 | STATISTICAL, REVERSION_AND_MOMENTUM, CROWDING, COUNTRY, INDUSTRY | Global coverage |
| **EUR** | TOP2500, TOP1200, TOP800, TOP400 | 1, 0 | STATISTICAL, REVERSION_AND_MOMENTUM, SLOW_AND_FAST, INDUSTRY, SUBINDUSTRY | European markets |
| **JPN** | TOP1600, TOP1200 | 1, 0 | STATISTICAL, REVERSION_AND_MOMENTUM, SLOW_AND_FAST, INDUSTRY, SUBINDUSTRY | Japan; excellent for guidance/revision |
| **ASI** | MINVOL1M, MINVOL10M, TOP500 | 1 | STATISTICAL, REVERSION_AND_MOMENTUM, INDUSTRY | Asia-Pacific |
| **CHN** | TOP2000U | 0, 1 | STATISTICAL, INDUSTRY, SUBINDUSTRY | China A-shares |
| **AMR** | TOP600 | 1, 0 | NONE, STATISTICAL, MARKET, SECTOR, INDUSTRY, SUBINDUSTRY | ⚠️ NO RAM, CROWDING, or SLOW_AND_FAST in AMR |

---

## 2. Verified Datasets & Real Field Names

### A. Alternative & Hiring Data (Low Production Correlation)
- **`hiring_trends`** (Category: Other | Regions: USA, GLB)
  - `fresh_open_positions_count` [Vector]
  - `rolling_84d_new_positions_sum` [Vector]
  - `aggregate_open_positions_count` [Vector]
  - *Proven Structure:* `group_rank(ts_rank(ts_mean(ts_backfill(vec_sum(fresh_open_positions_count), 60), 20), 252), industry)`
- **`workforce_flow_skills`** (Category: Other | Region: USA)
  - `employee_headcount_2`, `employee_headcount_3`
  - `employee_outflow_count_3`
  - `position_seniority_level_3`
- **`stock_search_trends`** (Category: Other | Region: USA)
  - `search_interest_today_equity_symbol`
  - `search_interest_28d_equity_symbol`
  - `search_interest_84d_equity_symbol`
  - `search_interest_1y_equity_symbol`

### B. Company Guidance & Analyst Revisions (Price-Free, Uncrowded)
- **`anl72`** (Category: Analyst / Guidance | Region: JPN)
  - `anl72_item_002_sales` [Vector]
  - `anl72_item_003_operating_profit` [Vector]
  - `anl72_item_005_net_income` [Vector]
  - `anl72_item_006_earnings_per_share` [Vector]
  - `anl72_item_007_dividend_lower_limit` [Vector]
  - `anl72_item_008_dividend_upper_limit` [Vector]
  - *Key Lesson:* Compare guided value vs trailing actual: `(guided - trailing) / (abs(trailing) + 0.01)` produces prod corr 0.30–0.34. Dividing by price/close increases prod corr to 0.75+!
- **`analyst_factor_signals`** (Category: Analyst | Region: GLB)
  - `ebitda_y1_estimate_change_3m`
  - `ebitda_y1_estimate_coeff_var`
  - `eps_estimate_trend_slope_1yr`
  - `ebitda_estimate_revision_magnitude`
- **`predictive_starmine`** (Category: Model | Region: GLB)
  - `arm_global_rank_score`
  - `arm_country_rank_score_3`
  - `analyst_revisions_score_2`
  - `arm_score_change_30d_4`

### C. Fundamentals & Accounting Quality (Slow Lookbacks, Low Turnover)
- **`fundamental23`** (Category: Fundamental | Region: JPN)
  - `assets`, `sales`, `cogs`, `eps`, `ebit`, `cashflow_op`, `debt`
  - *Gross Margin Improvement:* `ts_delta((sales - cogs) / sales, 252)`
  - *Accruals Quality:* `-group_rank((ebit - cashflow_op) / assets, industry)`
- **`fundamental44`** (Category: Fundamental | Region: GLB, USA)
  - `fnd44_perc_accruals`
  - `fnd44_cashflow_accruals`
  - `fnd44_mscore`
  - `fnd44_fscore`
  - `fnd44_working_capital_accruals`
- **`sustainable_profit`** (Category: Other / Fundamental | Region: USA)
  - `cash_flow_return_noa_change`
  - `external_funding_noa_change`
  - `financial_return_spread`
  - `financial_expense_coverage_ratio`

### D. Sentiment & News (Event/Novelty Fading)
- **`filing_sentiment`** (Category: Other / Sentiment | Region: USA)
  - `negative_sentiment_term_count`
  - `positive_sentiment_term_count`
  - `mean_sentiment_score`
  - `aggregate_sentiment_score_3`
- **`ai_news_scores`** (Category: Other | Region: USA)
  - `negative_sentiment_peak_value_3`
  - `negative_score_standard_deviation_3`
  - `neutral_score_average_value_3`
- **`order_book_imbalance`** (Category: Other | Region: USA)
  - `bid_trade_imbalance_all_levels`
  - `ask_trade_imbalance_all_levels`
  - `quote_to_trade_ratio`
  - `final_bid_ask_spread_bps`

---

## 3. How to Discover New Datasets in Console

If you want to use a dataset not listed above, run this in the Chrome console:
```javascript
// Example: inspect fields of dataset 'sentiment26'
await FIELDS('sentiment26');
```
It will display every field name, data type (matrix/vector), coverage percentage, and active user count. Pick fields with high coverage (> 70%) and lower user count.

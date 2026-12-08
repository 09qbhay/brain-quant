# FORMULA TEMPLATES (STRICT <= 8 OPS & <= 4 FIELDS)
> All templates below strictly adhere to:
> 1. `operators <= 8`
> 2. `fields <= 4` (including grouping)
> 3. Production correlation target `<= 0.40` (limit `<= 0.55`)
> 4. Turnover between 5% and 30%

---

## Template 1: Alternative Vector Trend (`TEMPLATE-ALT`)
- **Economic Rationale:** Captures slow shifts in non-financial activities (job openings, web interest, store traffic, patent filings).
- **Structure:**
  ```fastexpr
  group_rank(ts_rank(ts_mean(ts_backfill(vec_sum(<vector_field>), 60), 20), 252), industry)
  ```
- **Operator Count:** 5 (`group_rank`, `ts_rank`, `ts_mean`, `ts_backfill`, `vec_sum`) -> [PASS <= 8]
- **Field Count:** 2 (`<vector_field>`, `industry`) -> [PASS <= 4]
- **Recommended Neutralization:** `STATISTICAL` or `REVERSION_AND_MOMENTUM`
- **Decay:** 4 to 6

---

## Template 2: Accrual Quality & Cash Flow Backing
- **Economic Rationale:** High reported earnings without corresponding cash generation signal aggressive revenue recognition or impending write-downs. Negative accruals outperform.
- **Structure:**
  ```fastexpr
  -group_rank((<ebit> - <cashflow_op>) / (<assets> + 0.01), industry)
  ```
- **Operator Count:** 5 (`-` unary, `group_rank`, `-`, `/`, `+`) -> [PASS <= 8]
- **Field Count:** 4 (`<ebit>`, `<cashflow_op>`, `<assets>`, `industry`) -> [PASS <= 4]
- **Recommended Neutralization:** `INDUSTRY` or `SUBINDUSTRY`
- **Decay:** 2 to 4

---

## Template 3: Price-Free Guidance / Revision Spread
- **Economic Rationale:** Compares forward management guidance or consensus expectations against actual trailing results. Being price-free keeps production correlation exceptionally low (0.25–0.35).
- **Structure:**
  ```fastexpr
  group_rank((<guided_metric> - <trailing_metric>) / (abs(<trailing_metric>) + 0.01), industry)
  ```
- **Operator Count:** 5 (`group_rank`, `-`, `/`, `abs`, `+`) -> [PASS <= 8]
- **Field Count:** 3 (`<guided_metric>`, `<trailing_metric>`, `industry`) -> [PASS <= 4]
- **Recommended Neutralization:** `STATISTICAL` or `REVERSION_AND_MOMENTUM`
- **Decay:** 2 to 4

---

## Template 4: Margin Expansion / Operational Efficiency
- **Economic Rationale:** Companies expanding gross or operating margins over annual periods demonstrate competitive moat and pricing power.
- **Structure:**
  ```fastexpr
  group_rank(ts_delta((<sales> - <cogs>) / (<sales> + 0.01), 252), industry)
  ```
- **Operator Count:** 5 (`group_rank`, `ts_delta`, `-`, `/`, `+`) -> [PASS <= 8]
- **Field Count:** 3 (`<sales>`, `<cogs>`, `industry`) -> [PASS <= 4]
- **Recommended Neutralization:** `SUBINDUSTRY` or `STATISTICAL`
- **Decay:** 2

---

## Template 5: Safe Centered 2-Leg Blend
- **Economic Rationale:** Combining two uncorrelated economic drivers (e.g., operational hiring trend + fundamental quality) dampens volatility and secures a high Sharpe (> 1.80) while maintaining low correlation.
- **Rule for Blends:** Always subtract `0.5` from `group_rank` legs so each leg is zero-centered before summing. Uncentered blends accidentally short stocks with missing data!
- **Formula:**
  ```fastexpr
  add(0.6 * (group_rank(<field_a>, industry) - 0.5), 0.4 * (group_rank(<field_b>, industry) - 0.5), filter=true)
  ```
- **Operator Count:** 7 (`add`, `*`, `group_rank`, `-`, `*`, `group_rank`, `-`) -> [PASS <= 8]
- **Field Count:** 3 (`<field_a>`, `<field_b>`, `industry`) -> [PASS <= 4]
- **Categories:** Both fields should ideally belong to the SAME category, or at most TWO distinct categories to respect `pyramid cells <= 2`.

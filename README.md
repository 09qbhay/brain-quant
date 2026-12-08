DR# WORLDQUANT BRAIN — ALPHA BUILDER QUICKSTART GUIDE
> **Everything you need to build institutional-grade, low-correlation BRAIN alphas with an AI agent.**
> Hand this folder to Antigravity (or any coding agent), type **`start`**, and watch it work.

---

## ⚡ 3-Minute Setup

### Step 1: Open WorldQuant BRAIN in Chrome
1. Log in to [platform.worldquantbrain.com](https://platform.worldquantbrain.com).
2. Open Developer Tools: Press **`F12`** (or Right-Click anywhere -> **Inspect** -> switch to the **Console** tab).
3. Open `brain_harness.js` from this folder, copy all code, paste it into the Console, and press Enter.
4. Run:
   ```javascript
   await ME()
   ```
   Confirm it prints your WorldQuant BRAIN account ID.

### Step 2: Open Antigravity / Coding Agent
1. Open this `prompt/` directory in Antigravity or your AI workspace.
2. Ensure the AI has loaded `PROMPT.md` (or copy the contents of `PROMPT.md` into the chat).

### Step 3: Type `start`
Simply type:
```text
start
```
(or specify a target region, e.g. `start USA`, `start JPN`, `start EUR`, or `start GLB`).

The AI will immediately:
- Check your connection and configuration.
- Select a high-potential dataset from `DATASETS_AND_FIELDS.md`.
- Generate hypotheses and formulate compact expressions adhering to the 4 constraints.
- Test simulation batches via the console harness.
- Audit the results with `COMPLY`, `CHK`, `corr(id, 'prod')`, and `corr(id, 'self')`.
- Present submittable alpha cards ready for your approval!

---

## ⛔ The 4 Golden Constraints (Why They Matter)

Every alpha produced by this system is strictly audited against:

| Constraint | Limit | Why It Matters |
|---|---|---|
| **Data Fields** | **$\le 4$ fields** | WorldQuant anti-overfitting & ban rule. Grouping fields (`industry`, `subindustry`) are counted. |
| **Operators** | **$\le 8$ operators** | Low-complexity formulas generalize better and prevent model penalties. |
| **Production Correlation** | **$\le 0.55$** | Hard platform ceiling is 0.70. Keeping it $\le 0.55$ (ideally $\le 0.40$) ensures uniqueness vs all other quant consultants. |
| **Self Correlation** | **$< 0.35$** | Keeps your own alpha portfolio diversified and maximizes fee payouts. |
| **Pyramid Categories** | **$\le 2$ categories** | WorldQuant rule: an alpha touching 3+ categories receives **0** pyramid points. |

---

## 📁 What Is in This Folder?

- **`PROMPT.md`**: The master agent prompt containing the full quantitative workflow, strict gate logic, and submission protocols.
- **`README.md`**: This quickstart guide.
- **`brain_harness.js`**: JavaScript harness for Chrome DevTools Console that automates simulations, audits, correlation tests, and field lookups.
- **`DATASETS_AND_FIELDS.md`**: Verified field map and dataset cheat sheet across USA, EUR, GLB, ASI, and JPN (prevents hallucinations).
- **`FORMULA_TEMPLATES.md`**: Battle-tested templates for Alternative, Guidance, Fundamentals, and Blends that strictly use $\le 8$ operators and $\le 4$ fields.

---

## 🤖 Autonomous Submission & Direct Terminal Bridge

You have authorized autonomous submission of qualifying alphas. You have two ways to execute:

### Mode 1: Direct Chrome DevTools Console
1. Open [platform.worldquantbrain.com](https://platform.worldquantbrain.com) in Chrome.
2. Press **`F12`** -> **Console**.
3. Paste `brain_harness.js` and run:
   ```javascript
   await SUBMIT_ALL_QUALIFIED()
   ```
   This will inspect every unsubmitted alpha in your ID, audit each across all 8 mandatory quality gates, assign compliant names & descriptions, and autonomously submit all qualifying alphas!

---

### Mode 2: Full Terminal Automation (Remote Chrome Bridge)
Run Chrome with remote debugging on port 9222:
```powershell
Start-Process "C:\Program Files\Google\Chrome\Application\chrome.exe" -ArgumentList "--remote-debugging-port=9222","--user-data-dir=`"$env:LOCALAPPDATA\Google\Chrome\BrainProfile`"","https://platform.worldquantbrain.com"
```
Log in to BRAIN in that window, then run directly from your terminal:
- **Check connection:**
  ```powershell
  node brain_bridge.js status
  ```
- **Auto-submit all qualifying alphas in your ID:**
  ```powershell
  node brain_bridge.js submit-all
  ```
- **Simulate and auto-submit new candidate:**
  ```powershell
  node brain_bridge.js simulate
  ```
- **View persistent audit ledger:**
  ```powershell
  node brain_bridge.js report
  ```

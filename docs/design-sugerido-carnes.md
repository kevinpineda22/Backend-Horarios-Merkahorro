# Design: butcher suggestion (`sugerido-carnes`)

Status: **draft for review**, 2026-12-01. Nothing is built yet.

## Problem

Leaders can already schedule the meat counter by hand: in Programación, cargo «AUXILIAR DE CÁRNICOS» opens the manual
panel (team `CARGO:AUXILIAR DE CÁRNICOS`). There is no recommendation and no generated draft, so every leader builds the
week from scratch and nothing says how many butchers each hour needs.

The meat manager described how the counter really works:

1. **Staggered opening.** Not everybody comes early: at **06:00** only **two people** start (one prepares home-delivery
   orders, the other stocks the counter). The rest start as sales pick up.
2. **Closing.** The store closes at **20:00**; whoever closes stays until **20:30** to clean, put away and finish serving.
3. **Staff follows hourly sales**, with peaks around **10:00** and **17:00–20:00**.
4. **Special days:** the **15th / payday fortnight** and **promotion Wednesdays**.

## What the data says (Copacabana, PV001, read-only checks on 2026-12-01)

- SIESA business unit **`003` is meat** (`ventas_pdv_detalle.unidad_de_negocio`; top items: pierna, tocino, costilla de
  cerdo, pechuga, solomo). `001` is groceries, `002` fruver, null is bags and deliveries. Every sede has it, including the
  meat-only stores (Carnes Barbosa `00501`, Carnes López `01101`).
- About **200–270 invoices with meat per day**. Hourly shape matches the manager: a peak at 09:00–11:00 (up to ~29
  invoices/hour) and a high plateau 16:00–19:00 (~20); 2–8 invoices at 20:00.
- **Wednesdays** average 266 meat invoices vs 206 on Tuesdays (**+29 %**).
- **Payday days** (15, 16, 30, 31, 1) are usually **+20 % to +40 %** over the same weekday. The two exceptions were holidays,
  which the forecast already treats apart.
- The invoice time is the **checkout** time, not when the butcher served the customer: demand shows up a few minutes late.

## Approach

Reuse the cashier pipeline (forecast → headcount → generator → accuracy) with a second **demand unit**. Nothing about
cashiers changes except the payday factor (step 4), which helps both.

### 1. Data: meat demand per 15-minute slot

`ventas_pdv_detalle` has 36 M rows and only a `fecha_docto` index: a multi-day per-hour query times out. Add a sibling of
`ventas_pdv_resumen_cajeras`, built the same way (`scripts/create_cashiers_analytics.sql`, refreshed and reconciled by the
`postgrest_post.yml` workflow in Pagina-web_React):

```
merkahorro_siesa.ventas_pdv_resumen_negocio_franja
  (fecha, bodega, unidad_negocio, franja, facturas, devoluciones, lineas, kilos, venta, actualizado_en)
  primary key (fecha, bodega, unidad_negocio, franja)
```

- One row per invoice and business unit: an invoice with meat counts once for `003`, whatever else it has.
- Slot = the last `003` line of the invoice (same rule as the cashier table: last line).
- `kilos` = sum of `cantidad` on KL lines, kept for a later effort model.
- Reconciled against the source like the cashier refresh; backfill 420 days.

### 2. Backend: a recommendation per team

Today `sugerido_runs` is one per (sede, week). Add a `unit` column (`CAJAS` default, `CARNES`) to runs, overrides and the
read/compute routes (`?unit=CARNES`). The sales repo reads `ventas_pdv_resumen_negocio_franja` where
`unidad_negocio = '003'` for `CARNES`. Forecast, smoothing and holiday handling are reused as they are.

Headcount for `CARNES` = `max(minimum, ceil(meat invoices per hour / butcher productivity))`, plus fixed rules:

| Rule | Default | Why |
|---|---|---|
| `carnes.openingStart` / `openingCrew` | 06:00, 2 people | delivery orders + stocking |
| `carnes.openTime` | 07:00 (store opening) | counter serves from here |
| `carnes.closingEnd` | 20:30 | close at 20:00 + 30 min to finish |
| `carnes.minStaff` while open | 2 | never a single butcher on the counter |
| `carnes.demandShiftMinutes` | −15 | checkout time lags the counter |
| `carnes.productivity` | per sede, see open question 1 | |

No register cap applies (the counter has no "puestos de pago"); `carnes.maxStaff` per sede can play that role if the
counter has a physical limit.

### 3. Frontend: the meat panel gets the cashier tools

When the chosen cargo belongs to the meat team, the panel shows the recommendation (cards, day view) and starts from a
generated draft instead of a blank grid. `buildShiftDraft` already takes `rules`; meat passes the rules above (opening
crew, 20:30 end, no registers). Saving and publishing are unchanged (team `CARGO:…`).

Meat cargos: «AUXILIAR DE CÁRNICOS» and its unaccented spelling «AUXILIAR DE CARNICOS» (Llano has both, which today become
two separate teams). Normalize accents in `teamKeyFor` and confirm the full list (open question 3).

### 4. Payday factor (cashiers and meat)

Add a day-of-month effect to `forecastDay`: for target days 15, 16, 30/31 and 1, scale the forecast by the sede's
measured ratio (payday days vs the same weekday, last 6 months, holidays excluded), capped (for example 0.9–1.5). Measure
it per unit: meat and groceries may react differently. Backtest it against the current forecast before turning it on.

### 5. Accuracy

The existing Asertividad view compares suggested vs published vs real demand; with the `unit` dimension it works for meat
too. Productivity can be calibrated from the old scheduler's meat schedules (horarios.merkahorro.com keeps 9–13 «AUXILIAR
CARNES» per payroll cut in Copacabana) crossed with the `003` invoices of the same dates.

## Delivery slices

1. **Data table** (Pagina-web_React `scripts/` + workflow): create, backfill, reconcile. No user-visible change.
2. **Backend unit dimension + meat headcount** (Backend-Horarios-Merkahorro): migration, repo, routes, tests.
3. **Frontend meat panel** with recommendation and generated draft.
4. **Payday factor**, behind a setting, with a backtest report.

Each slice ships on its own; 1 → 2 → 3 depend on each other, 4 is independent.

## Open questions

1. **Productivity:** how many meat customers does one butcher serve per hour? If nobody knows, slice 2 estimates it from
   the old scheduler's schedules and the manager confirms.
2. **Opening and Sundays:** does the 06:00 crew of two apply every day and in every sede? Sunday sales stop around 17:00:
   what are the Sunday hours?
3. **Who is a butcher:** only «AUXILIAR DE CÁRNICOS», or also cutters/«HORNO»/meat-store staff? Are Carnes Barbosa and
   Carnes López scheduled as their own sedes?
4. **Payday days:** only the 15th and the 30th/last day, or also the 16th and the 1st (the data says those are high too)?

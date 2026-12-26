window.VtoSizeChart = (function () {
  var registry = null;

  function load() {
    if (registry) return registry;
    registry = { charts: {}, defaults: {} };
    var el = document.getElementById('VtoSizeChartRegistry');
    if (!el) return registry;
    try {
      var parsed = JSON.parse(el.textContent || '{}');
      registry = { charts: parsed.charts || {}, defaults: parsed.defaults || {} };
    } catch (e) {
      console.warn('[vto-sc] could not parse size-chart registry', e);
    }
    return registry;
  }

  /* Which chart a product gets is resolved in Liquid (snippets/size-chart-key.liquid)
     and handed to us as a chart key on a data attribute. We just look it up. */
  function getChart(key) {
    key = (key || '').trim();
    if (!key) return null;
    var reg = load();
    return reg.charts[key] || null;
  }

  var STYLE_ID = 'vto-sc-base-styles';
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    /* Mirrors the .sc-* styling that ships inline from /pages/size-chart, so an
       overridden chart looks identical even though that page is never fetched. */
    var css =
      '.sc-wrap *,.sc-wrap *::before,.sc-wrap *::after{box-sizing:border-box;margin:0;padding:0}' +
      ".sc-wrap{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;width:100%;max-width:380px;margin:0 auto;padding:1.5rem 1.1rem;background:#fff;border-radius:14px;border:1px solid #e5e5e5}" +
      '.sc-header{text-align:center;margin-bottom:1.1rem}' +
      '.sc-title{font-size:16px;font-weight:700;color:#111;margin-bottom:4px;line-height:1.3;letter-spacing:-0.01em}' +
      '.sc-sub{font-size:12px;color:#999;line-height:1.4}' +
      '.sc-tabs{display:flex;justify-content:center;margin-bottom:1.2rem}' +
      '.sc-tab-group{display:inline-flex;border:1px solid #ddd;border-radius:999px;overflow:hidden;background:#f5f5f5;padding:3px;gap:2px}' +
      '.sc-tab{padding:6px 20px;font-size:12px;font-weight:600;cursor:pointer;border:none;background:transparent;color:#999;transition:background .18s,color .18s;line-height:1;border-radius:999px}' +
      '.sc-tab.active{background:#111;color:#fff}' +
      '.sc-table-wrap{overflow-x:auto;border-radius:10px;border:1px solid #ebebeb}' +
      'table.sc{width:100%;border-collapse:collapse;table-layout:auto}' +
      'table.sc thead tr{background:#f7f7f7}' +
      'table.sc th{font-size:9px;font-weight:700;color:#777;padding:9px 6px 6px;text-align:center;border-bottom:1px solid #ebebeb;letter-spacing:.04em;text-transform:uppercase;line-height:1.3;white-space:nowrap}' +
      'table.sc th:first-child{text-align:left;padding-left:12px;width:52px}' +
      'table.sc td{font-size:13px;font-weight:500;color:#222;padding:9px 6px;text-align:center;border-bottom:1px solid #f2f2f2;line-height:1.2}' +
      'table.sc td:first-child{text-align:left;padding-left:12px}' +
      'table.sc tr:last-child td{border-bottom:none}' +
      'table.sc tbody tr:hover td{background:#fafafa}' +
      '.sc-badge{display:inline-block;font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;background:#f0f0f0;color:#333;letter-spacing:.02em}' +
      '.sc-unit{font-size:8px;color:#ccc;font-weight:500;margin-top:1px;letter-spacing:.02em;white-space:nowrap}' +
      '.sc-note{text-align:center;font-size:11px;color:#bbb;margin-top:12px;line-height:1.6}';
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css;
    document.head.appendChild(style);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function fmtNum(v) {
    if (typeof v !== 'number' || isNaN(v)) return esc(v);
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  }

  function convert(num, fromUnit, toUnit) {
    if (fromUnit === toUnit) return num;
    if (fromUnit === 'in' && toUnit === 'cm') return Math.round(num * 2.54);
    if (fromUnit === 'cm' && toUnit === 'in') return Math.round((num / 2.54) * 2) / 2;
    return num;
  }

  /* ── Fit engine ────────────────────────────────────────────────────────────
     "Find my size" estimates the shopper's chest from height, weight and build,
     then solves for the smallest stocked size that still leaves the room the
     garment was DESIGNED with. That last part is why this cannot be a single
     shared lookup table: a polo (regular fit, ease +2") and a t-shirt
     (oversized drop shoulder, ease +5") give the same body two different sizes,
     and both answers are correct. The ease lives with the measurements it
     describes, in snippets/size-chart-data.liquid.

     The chest estimate is a population regression, not a measurement:

         BMI      = kg / m²
         chest_cm ≈ 2·BMI + 44          (± a build offset, in inches)

     Height therefore enters only through BMI — which is the honest amount of
     signal it carries for chest girth. We say "about" everywhere in the copy
     and show the arithmetic, so a shopper can see when it does not describe
     them and fall back to the table.
     ──────────────────────────────────────────────────────────────────────── */

  var FALLBACK_BUILDS = [
    { label: 'Lean', offset: -1 },
    { label: 'Average', offset: 0 },
    { label: 'Broad', offset: 1 },
    { label: 'Heavier', offset: 2 }
  ];

  /* Anything wider than the designed ease by this much (inches) reads as a
     looser fit than intended, anything tighter by this much as a closer one.
     1" is half a size step on the tightest ladder we stock (the polo, 2"/size),
     so a size is only ever described as "relaxed" or "snug" once it is closer
     to the neighbouring size's intent than to its own. */
  var TONE_SLACK = 1;

  function toIn(v, unit) { return unit === 'cm' ? v / 2.54 : v; }

  function chartUnit(chart) { return chart && chart.unit === 'cm' ? 'cm' : 'in'; }

  function builds() {
    var reg = load();
    var b = reg.defaults && reg.defaults.builds;
    return b && b.length ? b : FALLBACK_BUILDS;
  }

  /* Per-chart FAQs come first, then the standing ones — a category can add to
     the list without having to restate everything. A chart FAQ that asks the
     same question as a standing one replaces it: the standing shrink answer
     speaks of cotton, which is wrong for the polyester jacket. */
  function faqsFor(chart) {
    var reg = load();
    var own = (chart && chart.faqs) || [];
    var def = (reg.defaults && reg.defaults.faqs) || [];
    var asked = {};
    for (var i = 0; i < own.length; i++) asked[own[i].q] = true;
    return own.concat(def.filter(function (f) { return !asked[f.q]; }));
  }

  /* Which measurement this chart solves on. Tops solve on the chest; a bottom
     has no chest column and is sized from the waist, so the column, the body
     model and the noun in the copy all move together. Absent = chest, which is
     every chart that existed before joggers. */
  function solveCfg(chart) {
    var c = (chart && chart.solve) || {};
    return {
      key: c.key || 'chest',
      metric: c.metric || c.key || 'chest',
      noun: c.noun || c.key || 'chest'
    };
  }

  /* Sizes that carry a usable measurement on the solve column, in inches. */
  function solveLadder(chart) {
    var unit = chartUnit(chart);
    var key = solveCfg(chart).key;
    var out = [];
    (chart.rows || []).forEach(function (r) {
      if (r[key] == null || r[key] === '') return;
      var n = Number(r[key]);
      if (isNaN(n)) return;
      out.push({ size: String(r.size == null ? '' : r.size), valIn: toIn(n, unit), raw: n });
    });
    return out;
  }

  /* The finder tab is only offered when the chart can actually answer. */
  function canFind(chart) {
    if (!chart || chart.ease == null || isNaN(Number(chart.ease))) return false;
    return solveLadder(chart).length > 0;
  }

  /* Body models, one per metric, both linear in BMI.

       chest_cm = 2.0 * BMI + 44
       waist_cm = 2.5 * BMI + 24

     The waist line is anchored on the Asian Indian adult male mean reported by
     Kulkarni et al. (PMC4189975): 78.5 cm at BMI 21.8, which this returns to
     the decimal. Its slope is steeper than the chest's because weight goes on
     centrally first — 2.5 cm of waist per BMI unit against 2.0 of chest.

     One caveat belongs here rather than in the copy: in that same paper waist
     correlates with BMI at r = 0.56 in Asian Indian men against r = 0.90 in US
     men, so BMI explains about a third of waist variance in this population
     where it explains four fifths of it there. The estimate is therefore softer
     than the chest one by nature, which is why the waist build offsets below
     are spread wider than the chest ones — build is carrying more of the signal
     — and why the finder leans harder on "compare it to something you own". */
  function estimateBodyIn(metric, heightCm, weightKg, buildOffsetIn) {
    var m = Number(heightCm) / 100;
    var kg = Number(weightKg);
    if (!(m > 0) || !(kg > 0)) return NaN;
    var bmi = kg / (m * m);
    var cm = metric === 'waist' ? (2.5 * bmi + 24) : (2 * bmi + 44);
    return cm / 2.54 + Number(buildOffsetIn || 0);
  }

  /* Back-compat for anything holding the old public name. */
  function estimateChestIn(heightCm, weightKg, buildOffsetIn) {
    return estimateBodyIn('chest', heightCm, weightKg, buildOffsetIn);
  }

  /* A build nudges the waist more than it nudges the chest, and in a different
     shape: "broad" means shoulders, which barely touches the waist, while
     "heavier" is defined as carrying weight around the middle, which is
     entirely waist. A chart whose builds carry no waist figure falls back to
     the chest one. */
  function buildOffsetFor(build, metric) {
    if (!build) return 0;
    if (metric === 'waist' && build.waist != null) return Number(build.waist);
    return Number(build.offset || 0);
  }

  function toneFor(gapIn, easeIn) {
    if (gapIn <= easeIn - TONE_SLACK) return 'snug';
    if (gapIn >= easeIn + TONE_SLACK) return 'relaxed';
    return 'designed';
  }

  var TONE_WORD = { snug: 'snug', designed: 'as designed', relaxed: 'relaxed' };

  function recommend(chart, bodyIn) {
    var ladder = solveLadder(chart);
    if (!ladder.length || isNaN(bodyIn)) return null;

    var easeIn = toIn(Number(chart.ease), chartUnit(chart));
    var need = bodyIn + easeIn;

    var index = -1;
    for (var i = 0; i < ladder.length; i++) {
      if (ladder[i].valIn >= need - 0.001) { index = i; break; }
    }
    /* Nothing is big enough: hand back the largest we stock and say so, rather
       than silently recommending a size that will not fit. */
    var atCeiling = index === -1;
    if (atCeiling) index = ladder.length - 1;

    var gapIn = ladder[index].valIn - bodyIn;
    var tone = toneFor(gapIn, easeIn);

    return {
      index: index,
      size: ladder[index].size,
      ladder: ladder,
      bodyIn: bodyIn,
      easeIn: easeIn,
      gapIn: gapIn,
      tone: tone,
      atCeiling: atCeiling,
      /* The polo case: the shopper is smaller than the smallest size is cut
         for. We still answer, but we say what will happen. */
      atFloor: index === 0 && tone === 'relaxed' && !atCeiling
    };
  }

  /* ── Presentation helpers ─────────────────────────────────────────────── */

  function unitVal(inches, unit) {
    var v = unit === 'cm' ? inches * 2.54 : inches;
    return unit === 'cm' ? String(Math.round(v)) : String(Math.round(v * 2) / 2);
  }

  function unitSuffix(unit) { return unit === 'cm' ? ' cm' : '"'; }

  function measure(inches, unit) { return unitVal(inches, unit) + unitSuffix(unit); }

  /* "Polo Size Chart" -> "polo", so the explanation can name the garment
     instead of saying "this product". */
  /* Names the garment in the result sentence: "This polo's L is cut to…".
     Derived from the title, which works while a chart covers one garment. A
     chart covering two does not survive it — "Hoodie & Sweatshirt Size Chart"
     became "this hoodie & sweatshirt's S" — so such a chart states its own
     noun. */
  function garmentNoun(chart) {
    if (chart.noun) return String(chart.noun);
    var t = String(chart.title || '').replace(/size\s*chart/i, '').trim();
    return t ? t.toLowerCase() : 'piece';
  }

  function feetInches(cm) {
    var total = Math.round(Number(cm) / 2.54);
    var ft = Math.floor(total / 12);
    var inch = total - ft * 12;
    return ft + "'" + inch + '"';
  }

  /* ── Markup ───────────────────────────────────────────────────────────────
     The wrapper keeps the .sc-* class names the injected-sheet stylesheets
     already target (.sc-wrap / .sc-header / .sc-tabs / .sc-table-wrap /
     .sc-note), so the sleek quick-add and VTO sheets keep flattening the card
     exactly as before. Everything new is .sg-* and styled by
     assets/size-guide.css.
     ──────────────────────────────────────────────────────────────────────── */

  function tabsHTML(chart) {
    var tabs = [['chart', 'Size guide']];
    if (canFind(chart)) tabs.push(['finder', 'Find my size']);
    if (faqsFor(chart).length) tabs.push(['faq', 'FAQs']);
    if (tabs.length < 2) return '';
    return '<div class="sg-tabs" role="tablist">' + tabs.map(function (t, i) {
      return '<button type="button" role="tab" class="sg-tab' + (i === 0 ? ' is-on' : '') +
        '" data-sg-tab="' + t[0] + '" aria-selected="' + (i === 0 ? 'true' : 'false') + '">' +
        esc(t[1]) + '</button>';
    }).join('') + '</div>';
  }

  function chartPanelHTML(chart, unit) {
    var cols = chart.cols || [];
    var ths = '<th>Size</th>' + cols.map(function (c) {
      return '<th>' + esc(c.label) + '<div class="sc-unit" data-sg-unit-label>' + unit + '</div></th>';
    }).join('');
    var note = chart.note || 'Measurements are of the garment, not the body.<br>For best fit, compare to a garment you already own.';
    return '<div class="sg-panel" data-sg-panel="chart">' +
      (chart.fit ? '<p class="sg-lead">' + esc(chart.fit) + '</p>' : '') +
      '<div class="sc-tabs"><div class="sc-tab-group">' +
        '<button type="button" class="sc-tab' + (unit === 'in' ? ' active' : '') + '" data-sc-unit="in">Inches</button>' +
        '<button type="button" class="sc-tab' + (unit === 'cm' ? ' active' : '') + '" data-sc-unit="cm">Centimeters</button>' +
      '</div></div>' +
      '<div class="sc-table-wrap"><table class="sc"><thead><tr>' + ths + '</tr></thead><tbody></tbody></table></div>' +
      '<p class="sc-note">' + note + '</p>' +
    '</div>';
  }

  function stepHTML(n, question, sub, control) {
    return '<div class="sg-step" data-sg-step="' + n + '"' + (n === 1 ? '' : ' hidden') + '>' +
      '<p class="sg-q">' + esc(question) + '</p>' +
      '<p class="sg-qsub">' + esc(sub) + '</p>' + control +
      '<div class="sg-btns">' +
        (n > 1 ? '<button type="button" class="sg-btn sg-btn--s" data-sg-back>Back</button>' : '') +
        '<button type="button" class="sg-btn sg-btn--p" data-sg-next>' +
          (n === 3 ? 'Find my size' : 'Next') +
        '</button>' +
      '</div>' +
    '</div>';
  }

  function finderPanelHTML(chart, state) {
    var b = builds();
    return '<div class="sg-panel" data-sg-panel="finder" hidden>' +
      '<div class="sg-finder">' +
        '<div class="sg-steps" data-sg-steps><i class="sg-dot is-on"></i><i class="sg-dot"></i><i class="sg-dot"></i></div>' +
        '<p class="sg-kicker">Not sure of your size? Answer three questions.</p>' +
        '<div data-sg-steps-wrap>' +
          stepHTML(1, 'How tall are you, without shoes?', 'In centimetres',
            '<div class="sg-val"><span data-sg-out="height">' + state.height + '</span><small>cm</small>' +
              '<span class="sg-alt-unit" data-sg-out="heightAlt">' + feetInches(state.height) + '</span></div>' +
            '<input class="sg-range" type="range" min="140" max="210" step="1" value="' + state.height +
              '" data-sg-in="height" aria-label="Height in centimetres">') +
          stepHTML(2, 'And roughly what do you weigh?', 'In kilograms',
            '<div class="sg-val"><span data-sg-out="weight">' + state.weight + '</span><small>kg</small></div>' +
            '<input class="sg-range" type="range" min="35" max="150" step="1" value="' + state.weight +
              '" data-sg-in="weight" aria-label="Weight in kilograms">') +
          stepHTML(3, 'How would you describe your build?', 'This fine-tunes the ' + solveCfg(chart).noun + ' estimate',
            '<div class="sg-val sg-val--word"><span data-sg-out="build">' + esc(b[state.build] ? b[state.build].label : '') + '</span></div>' +
            '<p class="sg-hint" data-sg-out="buildHint">' + esc(b[state.build] && b[state.build].hint ? b[state.build].hint : '') + '</p>' +
            /* A slider whose values are words, so the number a screen reader
               would otherwise read out is replaced with the label itself. */
            '<input class="sg-range" type="range" min="0" max="' + (b.length - 1) + '" step="1" value="' + state.build +
              '" data-sg-in="build" aria-label="Build" aria-valuetext="' +
              esc(b[state.build] ? b[state.build].label : '') + '">') +
        '</div>' +
        '<div class="sg-result" data-sg-result hidden aria-live="polite"></div>' +
      '</div>' +
    '</div>';
  }

  function faqPanelHTML(chart) {
    var items = faqsFor(chart);
    if (!items.length) return '';
    return '<div class="sg-panel" data-sg-panel="faq" hidden><div class="sg-acc">' +
      items.map(function (f) {
        return '<details class="sg-acc-item"><summary class="sg-acc-q">' + esc(f.q) +
          '<span class="sg-acc-mark" aria-hidden="true"></span></summary>' +
          '<div class="sg-acc-a">' + esc(f.a) + '</div></details>';
      }).join('') +
    '</div></div>';
  }

  function buildHTML(chart, state) {
    var sub = chart.sub || 'Garment measurements — pick your unit below';
    return '<div class="sc-wrap sg">' +
      '<div class="sc-header">' +
        '<p class="sc-title">' + esc(chart.title || 'Size Chart') + '</p>' +
        '<p class="sc-sub">' + esc(sub) + '</p>' +
      '</div>' +
      tabsHTML(chart) +
      chartPanelHTML(chart, state.unit) +
      (canFind(chart) ? finderPanelHTML(chart, state) : '') +
      faqPanelHTML(chart) +
    '</div>';
  }

  function renderRows(scope, chart, unit) {
    var tbody = scope.querySelector('tbody');
    if (!tbody) return;
    var cols = chart.cols || [];
    var srcUnit = chartUnit(chart);
    tbody.innerHTML = (chart.rows || []).map(function (r) {
      var cells = cols.map(function (c) {
        var raw = r[c.key];
        if (raw == null || raw === '') return '<td></td>';
        var num = Number(raw);
        if (isNaN(num)) return '<td>' + esc(raw) + '</td>';
        return '<td>' + fmtNum(convert(num, srcUnit, unit)) + '</td>';
      }).join('');
      return '<tr data-sg-row="' + esc(r.size || '') + '"><td><span class="sc-badge">' + esc(r.size || '') + '</span></td>' + cells + '</tr>';
    }).join('');
    Array.prototype.forEach.call(scope.querySelectorAll('[data-sg-unit-label]'), function (u) {
      u.textContent = unit;
    });
  }

  /* ── Result copy ───────────────────────────────────────────────────────── */

  /* How much room a given size leaves, in words.
     Near the top of a ladder the gap can round to zero or go negative, where
     "about 0" of room" reads like a bug and "about -1" of room" reads worse —
     so those get their own phrasing rather than a number. */
  function roomPhrase(chart, gapIn, easeIn, unit) {
    var noun = esc(solveCfg(chart).noun);
    var stretch = toIn(Number(chart && chart.stretch), chartUnit(chart));

    /* An elasticated waist inverts the usual sense of this sentence: the
       relaxed band is MEANT to sit under the body and the elastic closes the
       gap, so a negative number here is the design working, not a garment that
       does not fit. Saying "narrower than your waist, so this one will not fit"
       would be wrong on every correct recommendation. */
    if (stretch > 0) {
      var under = -gapIn;
      if (under > stretch + 0.001) {
        return ' — further under your ' + noun + ' than the band stretches, so this one will not reach.';
      }
      if (under < -0.5) return ' — wider than your ' + noun + ' even relaxed, so it will sit loose on the drawcord.';
      if (under < 0.5) return ' — level with your ' + noun + ', so the band will barely be working.';
      return ' — the band sits about ' + measure(under, unit) + ' under your ' + noun +
        ', which the elastic closes comfortably.';
    }

    if (gapIn < -0.25) return ' — <b>narrower</b> than your ' + noun + ', so this one will not fit.';
    if (gapIn < 0.5) return ' — no room to spare, so it will fit very close.';
    var tone = toneFor(gapIn, easeIn);
    return ' — about ' + measure(gapIn, unit) + ' of room' + (
      tone === 'designed' ? ', which is how it is meant to sit.'
        : tone === 'relaxed' ? ', so it will sit relaxed on you.'
          : ', so it will sit close.'
    );
  }

  /* One sentence, one source. The result and the neighbouring-size chips say
     the same thing about different sizes, so they build it the same way. */
  function whyHTML(chart, rec, index, unit) {
    var row = rec.ladder[index];
    var cfg = solveCfg(chart);
    var cut = Number(chart.stretch) > 0 ? 'has a relaxed ' + esc(cfg.noun) + ' of' : 'is cut to';
    return 'Your ' + esc(cfg.noun) + ' works out to about <b>' + measure(rec.bodyIn, unit) + '</b>. This ' +
      esc(garmentNoun(chart)) + "'s <b>" + esc(row.size) + '</b> ' + cut + ' <b>' +
      measure(row.valIn, unit) + '</b>' + roomPhrase(chart, row.valIn - rec.bodyIn, rec.easeIn, unit);
  }

  /* The result screen shows ONE size.

     It used to end with a chip per size, each carrying its own fit word — "XS
     snug · S snug · M as designed · L relaxed · XL relaxed". Six answers to a
     question the shopper asked once. A recommender that hedges across the whole
     ladder is not recommending anything, and the chips quietly competed with
     the big letter above them for which size was actually being suggested.

     One size, one sentence about it, one action. The two edge cases the ladder
     really does need to admit to — the recommendation being the largest or the
     smallest cut this style comes in — stay, as caveats on that one size. */
  function resultHTML(chart, rec, unit) {
    var why = whyHTML(chart, rec, rec.index, unit);

    var caveat = '';
    if (rec.atCeiling) {
      caveat = '<p class="sg-caveat">' + esc(rec.size) + ' is the largest we cut this style in, so it will sit closer than intended.</p>';
    } else if (rec.atFloor) {
      caveat = '<p class="sg-caveat">This style starts at ' + esc(rec.size) + ' — it will sit relaxed on you rather than fitted.</p>';
    }

    return '<div class="sg-res">' +
      '<p class="sg-res-lead">Based on your answers, we would suggest</p>' +
      '<div class="sg-big" data-sg-big>' + esc(rec.size) + '</div>' +
      '<p class="sg-why" data-sg-why>' + why + '</p>' +
      caveat +
      /* Empty and aria-live, so a refusal ("that size is sold out") is both
         seen and spoken without re-rendering the screen out from under the
         shopper. The only thing that ever writes here is commitNote(). */
      '<p class="sg-note" data-sg-note role="status" aria-live="polite" hidden></p>' +
      '<div class="sg-btns">' +
        '<button type="button" class="sg-btn sg-btn--s" data-sg-restart>Start over</button>' +
        /* Keeps data-sg-select AND data-sg-size: the result screen has no
           per-element listeners, only one delegated handler whose closest()
           selector is a fixed attribute list. A button carrying some new
           attribute instead would never fire, silently and with no console
           output. The label names the size because a screen reader scanning a
           button list, and a shopper glancing at a sheet, both need to know
           which size is about to be committed. */
        '<button type="button" class="sg-btn sg-btn--p" data-sg-select data-sg-size="' + esc(rec.size) +
          '" data-sg-label="Add ' + esc(rec.size) + ' to cart">Add ' + esc(rec.size) + ' to cart</button>' +
      '</div>' +
      '<p class="sg-fine">A guide, not a guarantee — if the fit is not right, returns and exchanges are free for 30 days.</p>' +
    '</div>';
  }

  /* ── Handing the answer back to the page ──────────────────────────────────
     The guide is rendered into four different surfaces, each with its own size
     control. Rather than teach the renderer about all four, we try them in the
     order they can be on screen and take the first one that is actually
     visible. getClientRects() rather than offsetParent: the sheets are
     position:fixed, which makes offsetParent null even when they are open.
     ──────────────────────────────────────────────────────────────────────── */

  function visible(el) {
    return !!(el && el.getClientRects && el.getClientRects().length);
  }

  function sameSize(a, b) {
    return String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase();
  }

  function selectInSleek(size) {
    var pills = document.getElementById('sleek-qa-pills');
    if (!visible(pills)) return false;
    var hit = null;
    Array.prototype.forEach.call(pills.querySelectorAll('.sleek-qa__pill'), function (p) {
      if (!hit && !p.disabled && sameSize(p.textContent, size)) hit = p;
    });
    if (!hit) return false;
    hit.click();
    return true;
  }

  function selectInVto(size) {
    var wrap = document.querySelector('[data-vto-size-pills]');
    if (!visible(wrap)) return false;
    var hit = null;
    Array.prototype.forEach.call(wrap.querySelectorAll('label'), function (l) {
      if (hit || !sameSize(l.textContent, size)) return;
      var input = l.htmlFor ? document.getElementById(l.htmlFor) : null;
      if (input && !input.disabled) hit = input;
    });
    if (!hit) return false;
    hit.click();
    return true;
  }

  /* The product page's own picker. Prefer the fieldset the theme marked as the
     size option; fall back to any radio carrying a matching option value, which
     covers stores where the option is named something other than "Size". */
  function selectInPicker(size) {
    var scopes = document.querySelectorAll('fieldset[data-option-slug="size"]');
    var pools = [];
    Array.prototype.forEach.call(scopes, function (s) { pools.push(s); });
    pools.push(document);

    for (var i = 0; i < pools.length; i++) {
      var radios = pools[i].querySelectorAll('input[type="radio"][data-option-value]');
      for (var j = 0; j < radios.length; j++) {
        var r = radios[j];
        if (!sameSize(r.getAttribute('data-option-value'), size)) continue;
        if (r.disabled || r.classList.contains('disabled')) continue;
        if (!r.checked) r.click();
        return true;
      }
    }
    return false;
  }

  /* A sticky buy bar's size rail, if the theme has one. Expects the bar to carry
     data-buy-bar and its size chips data-bb-chip and data-size. */
  function selectInBuyBar(size) {
    var bar = document.querySelector('[data-buy-bar]');
    if (!visible(bar)) return false;
    var hit = null;
    Array.prototype.forEach.call(bar.querySelectorAll('[data-bb-chip]'), function (c) {
      if (hit || c.disabled) return;
      if (sameSize(c.getAttribute('data-size'), size)) hit = c;
    });
    if (!hit) return false;
    hit.click();
    return true;
  }

  function applySize(size) {
    return selectInSleek(size) || selectInVto(size) || selectInPicker(size) || selectInBuyBar(size);
  }

  /* Close whichever surface is hosting us, so the shopper lands back on the
     product with their size already chosen. */
  var HOSTS = [
    ['.vto-sizechart', '[data-vto-sizechart-close]'],
    ['#sleek-qa-guide', '#sleek-qa-guide-back']
  ];

  function closeHost(target) {
    for (var i = 0; i < HOSTS.length; i++) {
      var host = target.closest(HOSTS[i][0]);
      if (!host) continue;
      var btn = host.querySelector(HOSTS[i][1]);
      if (btn) { btn.click(); return; }
    }
    var modal = target.closest('x-modal');
    if (modal && typeof modal.hide === 'function') modal.hide();
  }

  /* ── Adding the recommended size to the bag ───────────────────────────────

     WHY THIS IS NOT "applySize() THEN CLICK WHATEVER ADD BUTTON IS AROUND"

     applySize() probes the document in a fixed order and takes the first
     surface that looks visible. That is fine for selecting a size, where the
     worst case is selecting nothing. It is not remotely safe for adding to a
     cart, for two reasons found by walking each host:

       · While the guide panel is open, the quick-add sheet sets
         `.sleek-qa__sheet.show-guide .sleek-qa__main { display: none }`, and
         the size pills live inside it. So selectInSleek() fails its visibility
         test at the exact moment this runs, and the probe falls through to
         selectInPicker(), which has no visibility gate at all — it would
         select a size in the product page BEHIND the sheet.

       · The sheet is hidden with visibility/opacity, never display:none, and
         closing it does not empty its pills. A closed sheet therefore still
         reports client rects, and its stale pills belong to whichever product
         was quick-added last — a cross-sell, say. Probing could match one of
         those and add THE WRONG PRODUCT.

     So the host is resolved ONCE, from the element the guide was rendered
     into, exactly the way closeHost() does it — never by asking the document
     what happens to be on screen. Each host then runs its own sequence, in the
     only order that works for it: reveal the host's own controls, select the
     size there, add there.
     ─────────────────────────────────────────────────────────────────────── */

  function hostOf(target) {
    if (target.closest('#sleek-qa-guide')) return 'sleek';
    if (target.closest('.vto-sizechart')) return 'vto';
    return 'pdp';
  }

  /* Each step runs after a frame, because every one of these hosts reacts to
     the previous click by toggling a class or an attribute that the next step
     reads back. Same tick would read the state before the toggle. */
  function sequence(steps, done) {
    (function step(i) {
      if (i >= steps.length) { if (done) done(true); return; }
      var ok;
      try { ok = steps[i](); } catch (e) { ok = false; }
      if (ok === false) { if (done) done(false); return; }
      requestAnimationFrame(function () { step(i + 1); });
    })(0);
  }

  function clickable(el) {
    return !!(el && !el.disabled && visible(el));
  }

  /* Returns false synchronously when the size cannot be selected at all, so
     the caller can say so instead of leaving a button that promises a purchase
     and silently does nothing. */
  function commitToBag(target, size, done) {
    var kind = hostOf(target);

    if (kind === 'sleek') {
      /* Close the guide panel FIRST. Its own pills and add button are in a
         display:none subtree until it does. */
      var back = document.getElementById('sleek-qa-guide-back');
      if (!back) return false;
      sequence([
        function () { back.click(); return true; },
        function () { return selectInSleek(size); },
        function () {
          var form = document.getElementById('SleekQuickAddForm');
          var btn = form && form.querySelector('button[name="add"]');
          if (!clickable(btn)) return false;
          btn.click();
          return true;
        }
      ], done);
      return true;
    }

    if (kind === 'vto') {
      var closer = document.querySelector('.vto-sizechart [data-vto-sizechart-close]');
      sequence([
        function () { if (closer) closer.click(); return true; },
        function () { return selectInVto(size); },
        function () {
          var atc = document.querySelector('[data-vto-atc]');
          if (!clickable(atc)) return false;
          atc.click();
          return true;
        }
      ], done);
      return true;
    }

    /* PDP. The add goes through the sticky buy bar and nothing else.
       The theme's own submit is display:none; the buy module's add is disabled
       for the duration of a section re-render; and the theme picker writes the
       form's variant id one network round-trip after the radio is clicked, so
       clicking its submit straight away posts the PREVIOUS variant — the
       shopper is told L and gets S. The bar stamps its variant id
       synchronously immediately before clicking its own submit, refuses to add
       while unset, guards against double submits, and is present on every
       product template including the three that disable the variant picker. */
    var bar = document.querySelector('[data-buy-bar]');
    if (!visible(bar)) return false;
    var chip = null;
    Array.prototype.forEach.call(bar.querySelectorAll('[data-bb-chip]'), function (c) {
      if (!chip && !c.disabled && sameSize(c.getAttribute('data-size'), size)) chip = c;
    });
    if (!chip) return false;

    var modal = target.closest('x-modal');
    sequence([
      function () { if (modal && typeof modal.hide === 'function') modal.hide(); return true; },
      function () { chip.click(); return true; },
      function () {
        var cta = bar.querySelector('[data-bb-cta]');
        if (!clickable(cta)) return false;
        cta.click();
        return true;
      }
    ], done);
    return true;
  }

  /* ── Wiring ───────────────────────────────────────────────────────────── */

  function renderInto(target, chart) {
    if (!target || !chart) return;
    ensureStyles();

    var state = {
      unit: chart.display === 'cm' ? 'cm' : 'in',
      height: 172,
      weight: 68,
      build: 1,
      step: 1,
      rec: null
    };

    target.innerHTML = buildHTML(chart, state);
    var scope = target.querySelector('.sg') || target;
    renderRows(scope, chart, state.unit);

    /* ── unit toggle ── */
    var unitTabs = scope.querySelectorAll('.sc-tab[data-sc-unit]');
    Array.prototype.forEach.call(unitTabs, function (tab) {
      tab.addEventListener('click', function (e) {
        e.preventDefault();
        state.unit = tab.getAttribute('data-sc-unit');
        Array.prototype.forEach.call(unitTabs, function (t) { t.classList.remove('active'); });
        tab.classList.add('active');
        renderRows(scope, chart, state.unit);
        /* Keep the finder speaking the same unit as the table. */
        if (state.rec) showResult();
      });
    });

    /* ── panel tabs ── */
    var navTabs = scope.querySelectorAll('.sg-tab[data-sg-tab]');
    Array.prototype.forEach.call(navTabs, function (tab) {
      tab.addEventListener('click', function (e) {
        e.preventDefault();
        var name = tab.getAttribute('data-sg-tab');
        Array.prototype.forEach.call(navTabs, function (t) {
          var on = t === tab;
          t.classList.toggle('is-on', on);
          t.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        Array.prototype.forEach.call(scope.querySelectorAll('[data-sg-panel]'), function (p) {
          p.hidden = p.getAttribute('data-sg-panel') !== name;
        });
      });
    });

    if (!canFind(chart)) return;

    var stepsWrap = scope.querySelector('[data-sg-steps-wrap]');
    var resultEl = scope.querySelector('[data-sg-result]');
    var dots = scope.querySelectorAll('.sg-dot');
    var buildList = builds();

    function out(name, value) {
      var el = scope.querySelector('[data-sg-out="' + name + '"]');
      if (el) el.textContent = value;
    }

    function paintStep() {
      Array.prototype.forEach.call(scope.querySelectorAll('[data-sg-step]'), function (s) {
        s.hidden = Number(s.getAttribute('data-sg-step')) !== state.step;
      });
      Array.prototype.forEach.call(dots, function (d, i) {
        d.classList.toggle('is-on', i < state.step);
      });
    }

    function showSteps() {
      state.rec = null;
      if (stepsWrap) stepsWrap.hidden = false;
      if (resultEl) { resultEl.hidden = true; resultEl.innerHTML = ''; }
      var steps = scope.querySelector('[data-sg-steps]');
      if (steps) steps.hidden = false;
      var kicker = scope.querySelector('.sg-kicker');
      if (kicker) kicker.hidden = false;
      paintStep();
    }

    function showResult() {
      var metric = solveCfg(chart).metric;
      var offset = buildOffsetFor(buildList[state.build], metric);
      var rec = recommend(chart, estimateBodyIn(metric, state.height, state.weight, offset));
      if (!rec) return;
      state.rec = rec;
      if (stepsWrap) stepsWrap.hidden = true;
      var steps = scope.querySelector('[data-sg-steps]');
      if (steps) steps.hidden = true;
      var kicker = scope.querySelector('.sg-kicker');
      if (kicker) kicker.hidden = true;
      if (!resultEl) return;
      resultEl.hidden = false;
      resultEl.innerHTML = resultHTML(chart, rec, state.unit);
    }

    Array.prototype.forEach.call(scope.querySelectorAll('[data-sg-in]'), function (input) {
      input.addEventListener('input', function () {
        var key = input.getAttribute('data-sg-in');
        if (key === 'height') {
          state.height = Number(input.value);
          out('height', state.height);
          out('heightAlt', feetInches(state.height));
        } else if (key === 'weight') {
          state.weight = Number(input.value);
          out('weight', state.weight);
        } else if (key === 'build') {
          state.build = Number(input.value);
          var b = buildList[state.build] || {};
          out('build', b.label || '');
          out('buildHint', b.hint || '');
          input.setAttribute('aria-valuetext', b.label || '');
        }
      });
    });

    scope.addEventListener('click', function (e) {
      var el = e.target.closest ? e.target.closest('[data-sg-next],[data-sg-back],[data-sg-restart],[data-sg-select],[data-sg-size]') : null;
      if (!el || !scope.contains(el)) return;

      if (el.hasAttribute('data-sg-next')) {
        e.preventDefault();
        if (state.step >= 3) { showResult(); return; }
        state.step += 1;
        paintStep();
        return;
      }
      if (el.hasAttribute('data-sg-back')) {
        e.preventDefault();
        state.step = Math.max(1, state.step - 1);
        paintStep();
        return;
      }
      if (el.hasAttribute('data-sg-restart')) {
        e.preventDefault();
        state.step = 1;
        showSteps();
        return;
      }
      if (el.hasAttribute('data-sg-select')) {
        e.preventDefault();
        if (el.getAttribute('aria-busy') === 'true') return;   // no double-adds
        var size = el.getAttribute('data-sg-size');
        var note = scope.querySelector('[data-sg-note]');

        /* A recommendation is computed from the size chart, which knows
           nothing about stock. So the recommended size can be one nobody can
           buy — and every host's selector skips a disabled control, which used
           to leave a primary button that promised a purchase and did nothing
           at all. Say so instead, in a live region, and leave the shopper on
           the screen with "Start over" still under their thumb. */
        function refuse(message) {
          el.removeAttribute('aria-busy');
          el.disabled = false;
          el.textContent = el.getAttribute('data-sg-label') || el.textContent;
          if (note) { note.textContent = message; note.hidden = false; }
        }

        if (note) { note.hidden = true; note.textContent = ''; }
        el.setAttribute('aria-busy', 'true');
        el.disabled = true;
        el.textContent = 'Adding…';

        var started = commitToBag(target, size, function (ok) {
          if (!ok) refuse('Could not add ' + size + ' just now — please pick a size on the page.');
        });
        if (!started) {
          refuse(size + ' is not available right now — please pick another size on the page.');
        }
        return;
      }
    });
  }

  /* ── One entry point for consumers outside this guide ────────────────────
     The virtual try-on asks the same three questions and has to reach the same
     answer, in the same words, or the modal and the product page will quietly
     disagree with each other about a shopper's size.

     Rather than exporting the parts and letting the caller reassemble them —
     which is how two implementations of one rule start drifting — this takes
     the three answers and hands back everything a caller could need: the size,
     the ladder, the tone, the ease, the body estimate, and the sentence that
     explains it. `whyHtml` is the exact string the guide itself renders.

     Returns null when the chart cannot be solved, which the caller must treat
     as "no recommendation" rather than falling back to a guess.
     ─────────────────────────────────────────────────────────────────────── */
  function solve(chartKey, heightCm, weightKg, buildIndex, unit) {
    var chart = getChart(chartKey);
    if (!chart || !canFind(chart)) return null;

    var h = Number(heightCm);
    var w = Number(weightKg);
    if (!isFinite(h) || !isFinite(w) || h <= 0 || w <= 0) return null;

    var list = builds();
    var bi = Math.max(0, Math.min(list.length - 1, Number(buildIndex) || 0));
    var build = list[bi];
    var cfg = solveCfg(chart);
    var u = unit === 'cm' ? 'cm' : 'in';

    var bodyIn = estimateBodyIn(cfg.metric, h, w, buildOffsetFor(build, cfg.metric));
    var rec = recommend(chart, bodyIn);
    if (!rec) return null;

    return {
      size: rec.size,
      index: rec.index,
      ladder: rec.ladder,
      tone: rec.tone,
      toneWord: TONE_WORD[rec.tone] || '',
      easeIn: rec.easeIn,
      gapIn: rec.gapIn,
      bodyIn: rec.bodyIn,
      atCeiling: rec.atCeiling,
      atFloor: rec.atFloor,
      noun: cfg.noun,
      buildLabel: (build && build.label) || '',
      buildIndex: bi,
      /* Chest and waist regardless of which one this chart solves on, because
         the try-on sends both to the model as body context. */
      chestIn: estimateBodyIn('chest', h, w, buildOffsetFor(build, 'chest')),
      waistIn: estimateBodyIn('waist', h, w, buildOffsetFor(build, 'waist')),
      whyHtml: whyHTML(chart, rec, rec.index, u),
      fitLine: chart.fit || '',
      unit: u
    };
  }

  return {
    getChart: getChart,
    renderInto: renderInto,
    /* The try-on's fit step runs on these. builds() drives its third question;
       solve() answers it. */
    builds: builds,
    solve: solve,
    canSolve: function (chartKey) {
      var c = getChart(chartKey);
      return !!(c && canFind(c));
    },
    /* Exposed so the verification harness can exercise the fit engine directly
       against the shipped file rather than a reimplementation of it. */
    _fit: {
      estimateChestIn: estimateChestIn,
      estimateBodyIn: estimateBodyIn,
      recommend: recommend,
      toneFor: toneFor,
      canFind: canFind
    }
  };
})();

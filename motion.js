// CipherMate NEO-BRUTALIST theme layer — presentation + end-card shell.
//
// Loaded by the neo-brutalist build alongside the UNMODIFIED base app
// (app.mjs is byte-identical to the base build). This script never
// calls the backend and never reads or writes round state directly.
// Same proven mechanism as the mixed layer (Musa's standing rules are
// theme-independent); only the theme's CSS/motion language differs —
// here the letter-slam and stamp ARE the theme's native voice
// (drop-in + stamp is the neo-brutalist recipe itself), timed with a
// power4-out-like ease. It does three things, all driven by observing
// the base app's own DOM:
//
//   1) Piece slide (unchanged from the Bauhaus/Blueprint layer): diff
//      square->piece snapshots across the base board re-renders and
//      FLIP-animate an overlay clone of the moved piece (~300 ms).
//      Ambiguous diffs animate nothing.
//   2) Reveal moment: when the reveal panel gains its heading, add
//      body.revealed (theme CSS runs the seal-opening / stamp moment),
//      swap the seal label, and kineticize the reveal headline.
//   3) END-OF-ROUND CARD (the mixed theme's layout change): when the
//      base app finishes a round — observable as #btn-reveal becoming
//      enabled together with an end-of-round #status message — show
//      the centred card over the board. Its buttons are NOT cosmetic:
//        - "Reveal the Bot" clicks the base app's own #btn-reveal,
//          running the real close + reveal + verify flow;
//        - "Start New Game" clicks the base app's own #btn-start;
//        - after the reveal lands, the card switches to revealed mode
//          and "Verify Replay" surfaces the verdict paragraph the base
//          app already computed into #reveal (and scrolls it into
//          view, flashing its frame).
//      Kinetic typography (letter-slam) is applied ONLY to the card
//      headline and the reveal headline — the two key moments.
//
// prefers-reduced-motion: slides and letter-slams are disabled, but
// the end card itself still appears — it is a layout feature, not an
// animation.

(function () {
  var cfg = window.CM_MOTION || { duration: 300, easing: "cubic-bezier(.25,.9,.3,1.12)" };
  var reduced = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  var board = document.getElementById("board");
  if (!board) return;

  var statusEl = document.getElementById("status");
  var btnStart = document.getElementById("btn-start");
  var btnReveal = document.getElementById("btn-reveal");
  var revealEl = document.getElementById("reveal");
  var logEl = document.getElementById("log");

  // ---------- kinetic type (key moments only) ----------
  // Letters are grouped into nowrap word wrappers: bare per-letter
  // inline-blocks let the browser break lines mid-word ("TRICKST /
  // ER") on narrow cards — grouping keeps words whole.
  function kineticize(elm, text) {
    if (!elm) return;
    if (reduced) {
      elm.textContent = text;
      return;
    }
    elm.textContent = "";
    var i = 0;
    var words = text.split(" ");
    words.forEach(function (word, wi) {
      var w = document.createElement("span");
      w.style.display = "inline-block";
      w.style.whiteSpace = "nowrap";
      for (var idx = 0; idx < word.length; idx++) {
        var s = document.createElement("span");
        s.className = "kin-ch";
        s.textContent = word[idx];
        s.style.animationDelay = i * 28 + "ms";
        w.appendChild(s);
        i++;
      }
      elm.appendChild(w);
      if (wi < words.length - 1) elm.appendChild(document.createTextNode(" "));
      i++; // the space counts in the stagger rhythm
    });
  }

  // ---------- seal label reset helper ----------
  var sealStates = Array.prototype.slice.call(document.querySelectorAll(".seal-state"));
  var sealClosedText = sealStates.length ? sealStates[0].textContent : "Sealed";
  function resetSeal() {
    document.body.classList.remove("revealed");
    sealStates.forEach(function (st) {
      st.textContent = sealClosedText;
    });
  }

  // ---------- 1) piece slide ----------
  if (!reduced) {
    function snapshot() {
      var map = new Map();
      board.querySelectorAll("button.sq").forEach(function (btn) {
        var g = btn.textContent || "";
        if (g) map.set(btn.dataset.square, { glyph: g, cls: btn.classList.contains("pb") ? "pb" : "pw" });
      });
      return map;
    }
    var prev = snapshot();

    function animateMove(fromSq, toSq, glyph) {
      var fromBtn = board.querySelector('[data-square="' + fromSq + '"]');
      var toBtn = board.querySelector('[data-square="' + toSq + '"]');
      if (!fromBtn || !toBtn) return;
      var a = fromBtn.getBoundingClientRect();
      var b = toBtn.getBoundingClientRect();
      if (!a.width || !b.width) return;
      var cs = getComputedStyle(toBtn);
      var ghost = document.createElement("div");
      ghost.textContent = glyph;
      ghost.style.cssText =
        "position:fixed;z-index:60;pointer-events:none;display:grid;place-items:center;" +
        "left:" + b.left + "px;top:" + b.top + "px;width:" + b.width + "px;height:" + b.height + "px;" +
        "font-size:" + cs.fontSize + ";font-family:" + cs.fontFamily + ";line-height:1;" +
        "color:" + cs.color + ";text-shadow:" + cs.textShadow + ";" +
        "-webkit-text-stroke:" + (cs.webkitTextStroke || "") + ";" +
        "transform:translate(" + (a.left - b.left) + "px," + (a.top - b.top) + "px);";
      document.body.appendChild(ghost);
      var prevColor = toBtn.style.color;
      var prevShadow = toBtn.style.textShadow;
      toBtn.style.color = "transparent";
      toBtn.style.textShadow = "none";
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        ghost.remove();
        toBtn.style.color = prevColor;
        toBtn.style.textShadow = prevShadow;
      }
      var anim = ghost.animate(
        [{ transform: ghost.style.transform }, { transform: "translate(0px,0px)" }],
        { duration: cfg.duration, easing: cfg.easing, fill: "forwards" }
      );
      anim.onfinish = finish;
      anim.oncancel = finish;
      setTimeout(finish, cfg.duration + 120); // safety if WAAPI stalls
    }

    function group(map) {
      var g = new Map();
      map.forEach(function (v, sq) {
        var k = v.glyph + "|" + v.cls;
        if (!g.has(k)) g.set(k, []);
        g.get(k).push(sq);
      });
      return g;
    }

    function diff() {
      var next = snapshot();
      var gp = group(prev);
      var gn = group(next);
      var moves = [];
      gn.forEach(function (tos, k) {
        var froms = gp.get(k) || [];
        var newFrom = froms.filter(function (s) { return tos.indexOf(s) === -1; });
        var newTo = tos.filter(function (s) { return froms.indexOf(s) === -1; });
        if (newFrom.length === 1 && newTo.length === 1) {
          moves.push({ from: newFrom[0], to: newTo[0], glyph: k.split("|")[0] });
        }
      });
      prev = next;
      if (moves.length >= 1 && moves.length <= 2) {
        moves.forEach(function (m) { animateMove(m.from, m.to, m.glyph); });
      }
    }

    var queued = false;
    new MutationObserver(function () {
      if (queued) return;
      queued = true;
      requestAnimationFrame(function () {
        queued = false;
        diff();
      });
    }).observe(board, { childList: true });
  }

  // ---------- 3) end-of-round card ----------
  var card = document.getElementById("end-card");
  var ecKicker = document.getElementById("ec-kicker");
  var ecTitle = document.getElementById("ec-title");
  var ecSub = document.getElementById("ec-sub");
  var ecVerdict = document.getElementById("ec-verdict");
  var ecPrimary = document.getElementById("ec-primary");
  var ecSecondary = document.getElementById("ec-secondary");
  var cardState = "hidden"; // hidden | end | revealing | revealed
  var lastOutcome = null;

  var DEFAULT_SUB = "The bot's sealed profile is ready to be opened.";
  function outcomeFromStatus(t) {
    if (/you mated the mystery bot/.test(t)) return { kicker: "Round over", title: "CHECKMATE — YOU WIN", sub: DEFAULT_SUB };
    if (/the bot mated you/.test(t)) return { kicker: "Round over", title: "CHECKMATE — THE BOT WINS", sub: DEFAULT_SUB };
    if (/game is drawn/.test(t)) return { kicker: "Round over", title: "DRAW — NOBODY FALLS", sub: DEFAULT_SUB };
    if (/Move budget spent/.test(t)) return { kicker: "Round over", title: "OUT OF MOVES — THE BOT SURVIVES", sub: DEFAULT_SUB };
    if (/already ended/.test(t)) return { kicker: "Round over", title: "ROUND OVER", sub: "This round was already ended — its sealed profile can still be opened." };
    if (/Close the round to reveal/.test(t)) return { kicker: "Round over", title: "ROUND OVER", sub: DEFAULT_SUB };
    return null;
  }

  function showEnd(oc) {
    if (!card) return;
    lastOutcome = oc;
    cardState = "end";
    ecKicker.textContent = oc.kicker;
    kineticize(ecTitle, oc.title);
    ecSub.textContent = oc.sub;
    ecVerdict.hidden = true;
    ecVerdict.textContent = "";
    ecPrimary.textContent = "Reveal the Bot";
    ecSecondary.textContent = "Start New Game";
    card.hidden = false;
  }

  function showRevealed(title, seedLine) {
    if (!card) return;
    cardState = "revealed";
    ecKicker.textContent = "The bot was";
    kineticize(ecTitle, title);
    ecSub.textContent = seedLine || "Its profile is now public — replay the round and check that it played fair.";
    ecVerdict.hidden = true;
    ecVerdict.textContent = "";
    ecPrimary.textContent = "Verify Replay";
    ecSecondary.textContent = "Start New Game";
    card.hidden = false;
  }

  function hideCard() {
    if (card) card.hidden = true;
    cardState = "hidden";
  }

  function evaluate() {
    if (!card || !statusEl || !btnReveal) return;
    var t = statusEl.textContent || "";
    if (cardState === "revealed") {
      if (btnReveal.disabled) hideCard(); // a new round is starting
      return;
    }
    if (/^Revealing/.test(t)) {
      card.hidden = true;
      cardState = "revealing";
      return;
    }
    if (cardState === "revealing") {
      if (/Reveal failed|Could not close/.test(t) && lastOutcome) showEnd(lastOutcome);
      return;
    }
    if (!btnReveal.disabled) {
      var oc = outcomeFromStatus(t);
      if (oc && !(revealEl && revealEl.querySelector("h3"))) {
        showEnd(oc);
        return;
      }
    }
    if (btnReveal.disabled && cardState === "end") hideCard();
  }

  if (card && ecPrimary && ecSecondary) {
    ecPrimary.addEventListener("click", function () {
      if (cardState === "end") {
        // Run the base app's real close + reveal + verify flow.
        cardState = "revealing";
        card.hidden = true;
        if (btnReveal) btnReveal.click();
      } else if (cardState === "revealed" && revealEl) {
        // Surface the verdict the base app already computed into #reveal.
        var verdictP = revealEl.querySelector("p.ok, p.bad");
        if (verdictP) {
          ecVerdict.textContent = verdictP.textContent;
          ecVerdict.className = "ec-verdict " + (verdictP.classList.contains("ok") ? "ok" : "bad");
          ecVerdict.hidden = false;
          revealEl.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
          revealEl.classList.add("flash");
          setTimeout(function () { revealEl.classList.remove("flash"); }, 1200);
        }
      }
    });
    ecSecondary.addEventListener("click", function () {
      // Start a new round through the base app's own start flow.
      hideCard();
      if (btnStart) btnStart.click();
    });

    new MutationObserver(evaluate).observe(statusEl, { childList: true, characterData: true, subtree: true });
    new MutationObserver(evaluate).observe(btnReveal, { attributes: true, attributeFilter: ["disabled"] });
    if (logEl) {
      new MutationObserver(function () {
        var first = logEl.querySelector("li");
        if (first && /started on/.test(first.textContent || "")) {
          hideCard();
          resetSeal();
        }
      }).observe(logEl, { childList: true });
    }
  }

  // ---------- 2) reveal moment ----------
  if (revealEl) {
    new MutationObserver(function () {
      var h3 = revealEl.querySelector("h3");
      if (h3) {
        document.body.classList.add("revealed");
        sealStates.forEach(function (st) {
          if (st.dataset && st.dataset.open) st.textContent = st.dataset.open;
        });
        var rawTitle = h3.textContent || "";
        if (!h3.dataset.kin) {
          h3.dataset.kin = "1";
          kineticize(h3, rawTitle);
        }
        if (card && cardState !== "revealed") {
          var seedP = revealEl.querySelector("p");
          showRevealed(rawTitle.replace(/^It was:\s*/i, ""), seedP ? seedP.textContent : "");
        }
      } else if (revealEl.childElementCount === 0) {
        resetSeal();
        if (cardState === "revealed") hideCard();
      }
    }).observe(revealEl, { childList: true });
  }

  evaluate();
})();

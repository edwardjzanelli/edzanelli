/* The Viper listing's gallery and lightbox. The manifest is inlined by the build (src/data/viper-media.json),
   so the page works from file:// as well as from a server. No dependencies. */
(function () {
  "use strict";
  const data = JSON.parse(document.getElementById("viper-media").textContent);
  const items = data.items;
  const url = (p) => data.base + p;
  const grid = document.getElementById("viper-grid");
  const box = document.getElementById("viper-lightbox");
  const stage = document.getElementById("viper-lb-stage");
  const caption = document.getElementById("viper-lb-caption");
  const count = document.getElementById("viper-lb-count");
  const closeBtn = document.getElementById("viper-lb-close");
  const prevBtn = document.getElementById("viper-lb-prev");
  const nextBtn = document.getElementById("viper-lb-next");

  const clock = (sec) => {
    const s = Math.round(sec || 0);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  };
  const label = (it, i) => it.caption || (it.type === "video" ? "Video " : "Photo ") + (i + 1) + " of " + items.length;

  // The thumbnail grid, in manifest order.
  const frag = document.createDocumentFragment();
  items.forEach((it, i) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "viper-thumb" + (it.type === "video" ? " is-video" : "");
    b.dataset.index = String(i);
    b.setAttribute("aria-label", label(it, i) + (it.type === "video" ? ", " + clock(it.duration) : ""));
    const img = document.createElement("img");
    img.src = url(it.thumb);
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    b.appendChild(img);
    if (it.type === "video") {
      const play = document.createElement("span");
      play.className = "viper-play";
      play.setAttribute("aria-hidden", "true");
      const dur = document.createElement("span");
      dur.className = "viper-dur";
      dur.setAttribute("aria-hidden", "true");
      dur.textContent = clock(it.duration);
      b.append(play, dur);
    }
    li.appendChild(b);
    frag.appendChild(li);
  });
  grid.appendChild(frag);

  let index = -1;
  let opener = null;

  function show(i) {
    index = (i + items.length) % items.length;
    const it = items[index];
    stage.textContent = "";
    if (it.type === "video") {
      const v = document.createElement("video");
      v.controls = true;
      v.preload = "none";
      v.playsInline = true;
      v.setAttribute("playsinline", "");
      v.poster = url(it.poster);
      if (it.width && it.height) { v.width = it.width; v.height = it.height; }
      v.src = url(it.full);
      v.setAttribute("aria-label", label(it, index));
      stage.appendChild(v);
    } else {
      const img = document.createElement("img");
      if (it.width && it.height) { img.width = it.width; img.height = it.height; }
      img.alt = label(it, index);
      img.decoding = "async";
      img.style.backgroundImage = "url(\"" + url(it.thumb) + "\")";
      img.src = url(it.full);
      stage.appendChild(img);
      // The neighbours' photos, so the next step is instant.
      [index + 1, index - 1].forEach((j) => {
        const n = items[(j + items.length) % items.length];
        if (n.type === "photo") new Image().src = url(n.full);
      });
    }
    caption.textContent = it.caption || "";
    caption.hidden = !it.caption;
    count.textContent = (index + 1) + " / " + items.length;
  }

  function open(i, from) {
    opener = from || document.activeElement;
    box.hidden = false;
    document.documentElement.classList.add("viper-locked");
    show(i);
    closeBtn.focus();
  }

  function close() {
    stage.textContent = ""; // stops a playing video
    box.hidden = true;
    document.documentElement.classList.remove("viper-locked");
    index = -1;
    if (opener && opener.focus) opener.focus();
  }

  grid.addEventListener("click", (e) => {
    const b = e.target.closest(".viper-thumb");
    if (b) open(Number(b.dataset.index), b);
  });
  closeBtn.addEventListener("click", close);
  prevBtn.addEventListener("click", () => show(index - 1));
  nextBtn.addEventListener("click", () => show(index + 1));
  // A click on the backdrop (not on the photo, the video or a button) closes.
  box.addEventListener("click", (e) => { if (e.target === box || e.target === stage) close(); });

  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      // Leave the arrow keys to a focused video's own controls (seeking).
      if (e.target.tagName === "VIDEO") return;
      e.preventDefault();
      show(index + (e.key === "ArrowRight" ? 1 : -1));
      return;
    }
    if (e.key === "Tab") {
      // Focus stays inside the viewer.
      const f = [closeBtn, prevBtn, nextBtn, ...stage.querySelectorAll("video")];
      const at = f.indexOf(document.activeElement);
      e.preventDefault();
      const next = at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + f.length) % f.length;
      f[next].focus();
    }
  });
  // Focus that escapes (a click outside the buttons, a screen reader) is brought back.
  document.addEventListener("focusin", (e) => {
    if (!box.hidden && !box.contains(e.target)) closeBtn.focus();
  });

  // Swipe left or right on a phone. A swipe that starts on a video is left to the video.
  let sx = 0, sy = 0, swiping = false;
  box.addEventListener("touchstart", (e) => {
    swiping = e.touches.length === 1 && e.target.tagName !== "VIDEO";
    if (swiping) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }
  }, { passive: true });
  box.addEventListener("touchend", (e) => {
    if (!swiping) return;
    swiping = false;
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) show(index + (dx < 0 ? 1 : -1));
  }, { passive: true });
})();

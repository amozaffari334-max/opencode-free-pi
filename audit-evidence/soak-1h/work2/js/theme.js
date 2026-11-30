/* Colour theme: remembered choice, otherwise the operating-system preference.
   Loaded without `defer` so the theme is set before the first paint. */
(function () {
  "use strict";

  var STORAGE_KEY = "ember-oak-theme";
  var root = document.documentElement;
  var darkQuery = window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
  var button = null;

  function readStored() {
    try {
      var value = window.localStorage.getItem(STORAGE_KEY);
      return value === "dark" || value === "light" ? value : null;
    } catch (error) {
      return null;
    }
  }

  function store(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (error) {
      /* Private mode or storage disabled: the choice just won't persist. */
    }
  }

  function systemTheme() {
    return darkQuery && darkQuery.matches ? "dark" : "light";
  }

  function currentTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function apply(theme) {
    root.setAttribute("data-theme", theme);
    syncButton(theme);
  }

  function syncButton(theme) {
    if (!button) {
      return;
    }
    button.setAttribute("aria-pressed", theme === "dark" ? "true" : "false");
  }

  /* Apply before paint: stored choice wins, otherwise follow the system. */
  apply(readStored() || systemTheme());

  /* Until the visitor chooses explicitly, keep tracking the system setting. */
  if (darkQuery) {
    var onSystemChange = function (event) {
      if (!readStored()) {
        apply(event.matches ? "dark" : "light");
      }
    };
    if (darkQuery.addEventListener) {
      darkQuery.addEventListener("change", onSystemChange);
    } else if (darkQuery.addListener) {
      darkQuery.addListener(onSystemChange);
    }
  }

  function createButton() {
    var header = document.querySelector(".site-header .header-inner");
    if (!header || header.querySelector(".theme-toggle")) {
      return;
    }

    button = document.createElement("button");
    button.type = "button";
    button.className = "theme-toggle";
    button.setAttribute("aria-label", "Dark mode");
    button.setAttribute("aria-pressed", "false");
    button.innerHTML =
      '<svg class="icon-moon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path d="M20.4 14.6A8.6 8.6 0 0 1 9.4 3.6a8.7 8.7 0 1 0 11 11Z" />' +
      "</svg>" +
      '<svg class="icon-sun" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<circle cx="12" cy="12" r="4.2" />' +
      '<path d="M12 2.6v2.3M12 19.1v2.3M4.4 4.4l1.6 1.6M18 18l1.6 1.6M2.6 12h2.3M19.1 12h2.3M4.4 19.6l1.6-1.6M18 6l1.6-1.6" />' +
      "</svg>";

    button.addEventListener("click", function () {
      var next = currentTheme() === "dark" ? "light" : "dark";
      store(next);
      apply(next);
    });

    /* Sit beside the menu toggle, or at the end of the header if there isn't one. */
    var navToggle = header.querySelector(".nav-toggle");
    if (navToggle) {
      header.insertBefore(button, navToggle);
    } else {
      header.appendChild(button);
    }

    syncButton(currentTheme());
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", createButton);
  } else {
    createButton();
  }
})();

/* Shared behaviour for Ember & Oak. */
(function (root, factory) {
  "use strict";

  var api = factory();

  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  } else {
    root.EmberOak = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /* ---------- Validation helpers (browser + Node) ---------- */

  var validators = {
    name: function (value) {
      if (!value) {
        return "Please tell us your name.";
      }
      if (value.length < 2) {
        return "That looks a little short — at least 2 characters, please.";
      }
      return "";
    },
    email: function (value) {
      if (!value) {
        return "We need an email address to reply to.";
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
        return "That email address doesn't look right. Check it once more.";
      }
      return "";
    },
    message: function (value) {
      if (!value) {
        return "Add a message so we know how to help.";
      }
      if (value.length < 10) {
        return "A few more words, please — at least 10 characters.";
      }
      return "";
    }
  };

  var fieldNames = Object.keys(validators);

  function normalize(value) {
    return value == null ? "" : String(value).trim();
  }

  // Validate a plain object of contact fields. Returns { valid, errors }.
  function validateContact(values) {
    var source = values || {};
    var errors = {};

    fieldNames.forEach(function (name) {
      var message = validators[name](normalize(source[name]));
      if (message) {
        errors[name] = message;
      }
    });

    return {
      valid: Object.keys(errors).length === 0,
      errors: errors
    };
  }

  var api = {
    validators: validators,
    validateContact: validateContact
  };

  // Only touch the DOM when a document exists (i.e. in a browser).
  if (typeof document !== "undefined") {
    init();
    api.init = init;
  }

  return api;

  /* ---------- Browser bootstrap ---------- */

  function init() {
    // Let CSS know JS is available so it only hides the nav when it can reopen it.
    document.documentElement.classList.add("js");

    // Keep the footer year current.
    var year = document.getElementById("year");
    if (year) {
      year.textContent = String(new Date().getFullYear());
    }

    setupMobileNav();
    setupContactForm();
  }

  /* ---------- Mobile navigation ---------- */

  function setupMobileNav() {
    var header = document.querySelector(".site-header");
    var nav = header ? header.querySelector(".site-nav") : null;
    if (!header || !nav) {
      return;
    }

    var inner = nav.parentNode;
    if (!nav.id) {
      nav.id = "primary-nav";
    }

    var toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "nav-toggle";
    toggle.setAttribute("aria-controls", nav.id);
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "Open menu");
    toggle.innerHTML =
      '<span class="nav-toggle-box" aria-hidden="true">' +
      "<span></span><span></span><span></span>" +
      "</span>";
    inner.appendChild(toggle);

    var media = window.matchMedia
      ? window.matchMedia("(max-width: 1024px)")
      : null;

    function isOpen() {
      return nav.classList.contains("is-open");
    }

    function setOpen(open, moveFocus) {
      if (open) {
        nav.classList.add("is-open");
      } else {
        nav.classList.remove("is-open");
      }
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");

      if (moveFocus) {
        toggle.focus();
      }
    }

    toggle.addEventListener("click", function () {
      setOpen(!isOpen());
    });

    // Close after following an in-page link so the menu never covers content.
    nav.addEventListener("click", function (event) {
      var target = event.target;
      var link = target && target.closest ? target.closest("a") : null;
      if (link && isOpen()) {
        setOpen(false);
      }
    });

    document.addEventListener("keydown", function (event) {
      if ((event.key === "Escape" || event.key === "Esc") && isOpen()) {
        setOpen(false, true);
      }
    });

    document.addEventListener("click", function (event) {
      if (!isOpen()) {
        return;
      }
      if (toggle.contains(event.target) || nav.contains(event.target)) {
        return;
      }
      setOpen(false);
    });

    function handleBreakpoint() {
      if (media && !media.matches && isOpen()) {
        setOpen(false);
      }
    }

    if (media) {
      if (media.addEventListener) {
        media.addEventListener("change", handleBreakpoint);
      } else if (media.addListener) {
        media.addListener(handleBreakpoint);
      }
    }
  }

  /* ---------- Contact form ---------- */

  function setupContactForm() {
    var form = document.getElementById("contact-form");
    if (!form) {
      return;
    }

    var status = document.getElementById("form-status");

    function fieldFor(name) {
      return form.elements[name];
    }

    function errorFor(name) {
      return document.getElementById(name + "-error");
    }

    function setStatus(message, kind) {
      if (!status) {
        return;
      }
      status.textContent = message;
      status.className = "form-status" + (kind ? " " + kind : "");
    }

    function validateField(name) {
      var field = fieldFor(name);
      var error = errorFor(name);
      if (!field || !error || !validators[name]) {
        return true;
      }

      var message = validators[name](field.value.trim());
      error.textContent = message;
      error.hidden = !message;

      if (message) {
        field.classList.add("is-invalid");
        field.setAttribute("aria-invalid", "true");
      } else {
        field.classList.remove("is-invalid");
        field.removeAttribute("aria-invalid");
      }

      return !message;
    }

    function clearValidation() {
      fieldNames.forEach(function (name) {
        var field = fieldFor(name);
        var error = errorFor(name);

        if (field) {
          field.classList.remove("is-invalid");
          field.removeAttribute("aria-invalid");
        }
        if (error) {
          error.textContent = "";
          error.hidden = true;
        }
      });
    }

    fieldNames.forEach(function (name) {
      var field = fieldFor(name);
      var error = errorFor(name);
      if (!field || !error) {
        return;
      }

      field.addEventListener("blur", function () {
        validateField(name);
      });

      field.addEventListener("input", function () {
        if (status && status.classList.contains("is-error")) {
          setStatus("", "");
        }
        // Only correct a visible error while typing; never nag early.
        if (!error.hidden) {
          validateField(name);
        }
      });
    });

    form.addEventListener("submit", function (event) {
      event.preventDefault();

      var firstInvalid = null;

      fieldNames.forEach(function (name) {
        if (!validateField(name) && !firstInvalid) {
          firstInvalid = name;
        }
      });

      if (firstInvalid) {
        setStatus("Please fix the highlighted fields and try again.", "is-error");
        var field = fieldFor(firstInvalid);
        if (field) {
          field.focus();
        }
        return;
      }

      setStatus(
        "Thanks — your message is on its way. We usually reply within a day.",
        "is-success"
      );
      form.reset();
      clearValidation();

      // Move focus to the confirmation so screen readers announce it.
      if (status) {
        status.focus();
      }
    });
  }
});

/**
 * ============================================================================
 * NEBULA ANALYTICS — MAIN JAVASCRIPT MODULE
 * Vanilla JS interattivo ad alte prestazioni, accessibile e modulare.
 * ============================================================================
 */

'use strict';

/**
 * Verifica se l'utente ha impostato la preferenza per la riduzione del movimento.
 * @returns {boolean}
 */
const prefersReducedMotion = () => {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
};

/* ============================================================================
   1. NAVBAR & SCROLL-SPY MODULE
   ============================================================================ */
const initNavbar = () => {
  const navbar = document.getElementById('navbar');
  const navLinks = document.querySelectorAll('[data-nav-link]');
  const sections = document.querySelectorAll('section[id], header[id]');

  if (!navbar) return;

  // Toggle classe .scrolled oltre i 10px di scroll
  const handleScroll = () => {
    if (window.scrollY > 10) {
      navbar.classList.add('scrolled');
    } else {
      navbar.classList.remove('scrolled');
    }
  };

  window.addEventListener('scroll', handleScroll, { passive: true });
  handleScroll();

  // Scroll-spy con IntersectionObserver
  const spyObserver = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const activeId = entry.target.getAttribute('id');
          navLinks.forEach((link) => {
            const href = link.getAttribute('href');
            if (href === `#${activeId}`) {
              link.classList.add('is-active');
            } else {
              link.classList.remove('is-active');
            }
          });
        }
      });
    },
    {
      root: null,
      rootMargin: '-20% 0px -70% 0px',
      threshold: 0,
    }
  );

  sections.forEach((sec) => spyObserver.observe(sec));
};

/* ============================================================================
   2. MOBILE NAVIGATION DRAWER
   ============================================================================ */
const initMobileMenu = () => {
  const hamburgerBtn = document.getElementById('hamburgerBtn');
  const mobileDrawer = document.getElementById('mobileDrawer');
  const drawerLinks = document.querySelectorAll('.mobile-drawer__link, .mobile-drawer__cta');

  if (!hamburgerBtn || !mobileDrawer) return;

  const toggleMenu = (open) => {
    const shouldOpen = open !== undefined ? open : !hamburgerBtn.classList.contains('is-active');

    hamburgerBtn.classList.toggle('is-active', shouldOpen);
    hamburgerBtn.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    hamburgerBtn.setAttribute('aria-label', shouldOpen ? 'Chiudi menu di navigazione' : 'Apri menu di navigazione');

    mobileDrawer.classList.toggle('is-open', shouldOpen);
    mobileDrawer.setAttribute('aria-hidden', shouldOpen ? 'false' : 'true');

    // Previeni scroll del body quando aperto
    document.body.style.overflow = shouldOpen ? 'hidden' : '';
  };

  hamburgerBtn.addEventListener('click', () => toggleMenu());

  // Chiudi cliccando su un link
  drawerLinks.forEach((link) => {
    link.addEventListener('click', () => toggleMenu(false));
  });

  // Chiudi premendo tasto Escape
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && hamburgerBtn.classList.contains('is-active')) {
      toggleMenu(false);
      hamburgerBtn.focus();
    }
  });

  // Chiudi cliccando fuori dal drawer (sullo sfondo)
  mobileDrawer.addEventListener('click', (e) => {
    if (e.target === mobileDrawer) {
      toggleMenu(false);
    }
  });
};

/* ============================================================================
   3. COUNT-UP ANIMATO DEI NUMERI HERO
   ============================================================================ */
const initCountUp = () => {
  const counters = document.querySelectorAll('.count-up');
  if (counters.length === 0) return;

  /**
   * Easing function quadratic out
   * @param {number} t Progress (0 to 1)
   * @returns {number}
   */
  const easeOutQuad = (t) => t * (2 - t);

  /**
   * Formatta un numero con la localizzazione it-IT
   * @param {number} val 
   * @param {number} decimals 
   * @returns {string}
   */
  const formatNumber = (val, decimals = 0) => {
    if (decimals > 0) {
      return val.toLocaleString('it-IT', {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
    }
    return Math.floor(val).toLocaleString('it-IT');
  };

  /**
   * Anima un singolo contatore
   * @param {HTMLElement} el 
   */
  const startCounter = (el) => {
    const target = parseFloat(el.getAttribute('data-counter') || '0');
    const decimals = parseInt(el.getAttribute('data-decimals') || '0', 10);
    const suffix = el.getAttribute('data-suffix') || '';
    const duration = 2000; // ms

    if (prefersReducedMotion()) {
      el.textContent = `${formatNumber(target, decimals)}${suffix}`;
      return;
    }

    const startTime = performance.now();

    const updateCounter = (currentTime) => {
      const elapsed = currentTime - startTime;
      const progress = Math.min(elapsed / duration, 1);
      const easedProgress = easeOutQuad(progress);
      const currentVal = easedProgress * target;

      el.textContent = `${formatNumber(currentVal, decimals)}${suffix}`;

      if (progress < 1) {
        requestAnimationFrame(updateCounter);
      } else {
        el.textContent = `${formatNumber(target, decimals)}${suffix}`;
      }
    };

    requestAnimationFrame(updateCounter);
  };

  const counterObserver = new IntersectionObserver(
    (entries, observer) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          startCounter(entry.target);
          observer.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.2 }
  );

  counters.forEach((counter) => counterObserver.observe(counter));
};

/* ============================================================================
   4. REVEAL-ON-SCROLL CON STAGGER
   ============================================================================ */
const initRevealOnScroll = () => {
  const revealElements = document.querySelectorAll('[data-reveal]');
  if (revealElements.length === 0) return;

  if (prefersReducedMotion()) {
    revealElements.forEach((el) => el.classList.add('is-revealed'));
    return;
  }

  const revealObserver = new IntersectionObserver(
    (entries, observer) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          const el = entry.target;
          
          // Calcola eventuale stagger tra elementi fratelli
          const parent = el.parentElement;
          if (parent) {
            const siblings = Array.from(parent.querySelectorAll('[data-reveal]'));
            const index = siblings.indexOf(el);
            if (index > 0) {
              el.style.transitionDelay = `${index * 80}ms`;
            }
          }

          el.classList.add('is-revealed');
          observer.unobserve(el);
        }
      });
    },
    {
      threshold: 0.12,
      rootMargin: '0px 0px -40px 0px',
    }
  );

  revealElements.forEach((el) => revealObserver.observe(el));
};

/* ============================================================================
   5. HOW IT WORKS TIMELINE PROGRESS LINE
   ============================================================================ */
const initTimelineProgress = () => {
  const timeline = document.getElementById('stepsTimeline');
  const progressLine = document.getElementById('stepsProgress');

  if (!timeline || !progressLine) return;

  const updateProgress = () => {
    const rect = timeline.getBoundingClientRect();
    const windowHeight = window.innerHeight;

    // Inizia a riempirsi quando il top della timeline entra a metà viewport
    const startOffset = windowHeight * 0.7;
    const endOffset = windowHeight * 0.3;

    const totalHeight = rect.height;
    const currentProgress = (startOffset - rect.top) / (totalHeight + startOffset - endOffset);

    const clampedProgress = Math.min(Math.max(currentProgress, 0), 1);
    progressLine.style.height = `${clampedProgress * 100}%`;
  };

  window.addEventListener('scroll', updateProgress, { passive: true });
  window.addEventListener('resize', updateProgress);
  updateProgress();
};

/* ============================================================================
   6. PRICING TOGGLE (MENSILE / ANNUALE) CON LOCALSTORAGE
   ============================================================================ */
const initPricing = () => {
  const toggleBtn = document.getElementById('pricingToggle');
  const priceAmounts = document.querySelectorAll('.pricing-card__amount[data-price-monthly]');
  const growthBillingNote = document.getElementById('growthBillingNote');

  if (!toggleBtn) return;

  const STORAGE_KEY = 'nebula_pricing_plan';

  /**
   * Aggiorna la vista dei prezzi
   * @param {boolean} isAnnual 
   */
  const setPricingMode = (isAnnual) => {
    toggleBtn.setAttribute('aria-checked', isAnnual ? 'true' : 'false');

    priceAmounts.forEach((el) => {
      const monthly = el.getAttribute('data-price-monthly');
      const annual = el.getAttribute('data-price-annual');

      // Animazione rapida di flip/slide
      el.style.transform = 'translateY(-10px)';
      el.style.opacity = '0';

      setTimeout(() => {
        el.textContent = isAnnual ? annual : monthly;
        el.style.transform = 'translateY(0)';
        el.style.opacity = '1';
      }, 150);
    });

    if (growthBillingNote) {
      growthBillingNote.textContent = isAnnual ? 'Fatturato annualmente (-20%)' : 'Fatturato mensilmente';
    }

    try {
      localStorage.setItem(STORAGE_KEY, isAnnual ? 'annual' : 'monthly');
    } catch (e) {
      // Ignora errori di storage in sandbox private
    }
  };

  // Carica stato salvato o default mensile
  let savedMode = 'monthly';
  try {
    savedMode = localStorage.getItem(STORAGE_KEY) || 'monthly';
  } catch (e) {}

  const initialIsAnnual = savedMode === 'annual';
  setPricingMode(initialIsAnnual);

  toggleBtn.addEventListener('click', () => {
    const currentChecked = toggleBtn.getAttribute('aria-checked') === 'true';
    setPricingMode(!currentChecked);
  });
};

/* ============================================================================
   7. TESTIMONIALS CAROUSEL / SLIDER ACCESSORIALE
   ============================================================================ */
const initTestimonialsCarousel = () => {
  const track = document.getElementById('testimonialsTrack');
  const slides = document.querySelectorAll('.testimonial-card');
  const prevBtn = document.getElementById('carouselPrevBtn');
  const nextBtn = document.getElementById('carouselNextBtn');
  const dots = document.querySelectorAll('.carousel-dot');
  const carouselContainer = document.getElementById('testimonialsCarousel');

  if (!track || slides.length === 0) return;

  let currentIndex = 0;
  let autoplayTimer = null;
  const autoplayDelay = 5000;

  /**
   * Sposta il carosello all'indice specificato
   * @param {number} index 
   */
  const goToSlide = (index) => {
    currentIndex = (index + slides.length) % slides.length;

    // Spostamento orizzontale
    track.style.transform = `translateX(-${currentIndex * 100}%)`;

    // Aggiorna classi e stati ARIA
    slides.forEach((slide, idx) => {
      const isActive = idx === currentIndex;
      slide.classList.toggle('is-active', isActive);
      slide.setAttribute('aria-hidden', isActive ? 'false' : 'true');
    });

    dots.forEach((dot, idx) => {
      const isActive = idx === currentIndex;
      dot.classList.toggle('is-active', isActive);
      dot.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
  };

  const nextSlide = () => goToSlide(currentIndex + 1);
  const prevSlide = () => goToSlide(currentIndex - 1);

  // Event Listeners controlli
  if (nextBtn) nextBtn.addEventListener('click', () => { nextSlide(); resetAutoplay(); });
  if (prevBtn) prevBtn.addEventListener('click', () => { prevSlide(); resetAutoplay(); });

  dots.forEach((dot, idx) => {
    dot.addEventListener('click', () => {
      goToSlide(idx);
      resetAutoplay();
    });
  });

  // Autoplay con gestione pausa su hover e focus
  const startAutoplay = () => {
    if (prefersReducedMotion()) return;
    stopAutoplay();
    autoplayTimer = setInterval(nextSlide, autoplayDelay);
  };

  const stopAutoplay = () => {
    if (autoplayTimer) {
      clearInterval(autoplayTimer);
      autoplayTimer = null;
    }
  };

  const resetAutoplay = () => {
    stopAutoplay();
    startAutoplay();
  };

  if (carouselContainer) {
    carouselContainer.addEventListener('mouseenter', stopAutoplay);
    carouselContainer.addEventListener('mouseleave', startAutoplay);
    carouselContainer.addEventListener('focusin', stopAutoplay);
    carouselContainer.addEventListener('focusout', startAutoplay);
  }

  // Gestione Swipe / Drag Touch
  let touchStartX = 0;
  let touchEndX = 0;

  track.addEventListener(
    'touchstart',
    (e) => {
      touchStartX = e.changedTouches[0].screenX;
      stopAutoplay();
    },
    { passive: true }
  );

  track.addEventListener(
    'touchend',
    (e) => {
      touchEndX = e.changedTouches[0].screenX;
      const diffX = touchStartX - touchEndX;
      const threshold = 50;

      if (Math.abs(diffX) > threshold) {
        if (diffX > 0) {
          nextSlide();
        } else {
          prevSlide();
        }
      }
      startAutoplay();
    },
    { passive: true }
  );

  // Inizializza
  goToSlide(0);
  startAutoplay();
};

/* ============================================================================
   8. FAQ ACCORDION
   ============================================================================ */
const initFAQ = () => {
  const faqItems = document.querySelectorAll('.faq-item');
  if (faqItems.length === 0) return;

  faqItems.forEach((item) => {
    const trigger = item.querySelector('.faq-item__trigger');
    if (!trigger) return;

    trigger.addEventListener('click', () => {
      const isOpen = item.classList.contains('is-open');

      // Chiudi gli altri accordion per una vista pulita
      faqItems.forEach((other) => {
        if (other !== item) {
          other.classList.remove('is-open');
          const otherTrigger = other.querySelector('.faq-item__trigger');
          if (otherTrigger) otherTrigger.setAttribute('aria-expanded', 'false');
        }
      });

      // Toggle elemento corrente
      item.classList.toggle('is-open', !isOpen);
      trigger.setAttribute('aria-expanded', !isOpen ? 'true' : 'false');
    });
  });
};

/* ============================================================================
   9. NEWSLETTER FORM CON VALIDAZIONE INLINE
   ============================================================================ */
const initNewsletter = () => {
  const form = document.getElementById('newsletterForm');
  const input = document.getElementById('newsletterEmail');
  const feedback = document.getElementById('newsletterFeedback');

  if (!form || !input || !feedback) return;

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = input.value.trim();

    if (!value) {
      feedback.textContent = 'Inserisci un indirizzo email.';
      feedback.className = 'newsletter-form__feedback is-error';
      input.focus();
      return;
    }

    if (!emailRegex.test(value)) {
      feedback.textContent = 'Inserisci un indirizzo email valido (es. nome@dominio.com).';
      feedback.className = 'newsletter-form__feedback is-error';
      input.focus();
      return;
    }

    // Successo
    feedback.textContent = '✓ Iscrizione confermata! Ti abbiamo inviato una email di benvenuto.';
    feedback.className = 'newsletter-form__feedback is-success';
    input.value = '';

    setTimeout(() => {
      feedback.textContent = '';
      feedback.className = 'newsletter-form__feedback';
    }, 6000);
  });
};

/* ============================================================================
   10. BACK TO TOP BUTTON
   ============================================================================ */
const initBackToTop = () => {
  const backToTopBtn = document.getElementById('backToTopBtn');
  if (!backToTopBtn) return;

  const handleScroll = () => {
    if (window.scrollY > 600) {
      backToTopBtn.classList.add('is-visible');
    } else {
      backToTopBtn.classList.remove('is-visible');
    }
  };

  window.addEventListener('scroll', handleScroll, { passive: true });
  handleScroll();

  backToTopBtn.addEventListener('click', () => {
    window.scrollTo({
      top: 0,
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  });
};

/* ============================================================================
   11. CUSTOM CURSOR (DESKTOP CON POINTER FINE)
   ============================================================================ */
const initCustomCursor = () => {
  const cursor = document.getElementById('customCursor');
  if (!cursor) return;

  // Attiva solo su desktop con mouse preciso e senza prefers-reduced-motion
  const hasFinePointer = window.matchMedia('(pointer: fine)').matches;
  if (!hasFinePointer || prefersReducedMotion()) {
    cursor.style.display = 'none';
    return;
  }

  const dot = cursor.querySelector('.custom-cursor__dot');
  const ring = cursor.querySelector('.custom-cursor__ring');

  let mouseX = -100;
  let mouseY = -100;
  let ringX = -100;
  let ringY = -100;

  window.addEventListener('mousemove', (e) => {
    mouseX = e.clientX;
    mouseY = e.clientY;

    if (dot) {
      dot.style.transform = `translate3d(${mouseX}px, ${mouseY}px, 0)`;
    }
  });

  // Lerp smoothing sul ring esterno
  const renderCursor = () => {
    ringX += (mouseX - ringX) * 0.2;
    ringY += (mouseY - ringY) * 0.2;

    if (ring) {
      ring.style.transform = `translate3d(${ringX}px, ${ringY}px, 0)`;
    }

    requestAnimationFrame(renderCursor);
  };
  requestAnimationFrame(renderCursor);

  // Hover state su elementi interattivi
  const interactiveSelector = 'a, button, [data-cursor="hover"], input, textarea, select, [role="switch"]';
  
  document.addEventListener('mouseover', (e) => {
    const target = e.target.closest(interactiveSelector);
    if (target) {
      cursor.classList.add('is-hovered');
    }
  });

  document.addEventListener('mouseout', (e) => {
    const target = e.target.closest(interactiveSelector);
    if (target) {
      cursor.classList.remove('is-hovered');
    }
  });

  document.addEventListener('mouseleave', () => {
    cursor.style.opacity = '0';
  });

  document.addEventListener('mouseenter', () => {
    cursor.style.opacity = '1';
  });
};

/* ============================================================================
   12. COPYRIGHT DINAMICO
   ============================================================================ */
const initCopyrightYear = () => {
  const yearEl = document.getElementById('currentYear');
  if (yearEl) {
    yearEl.textContent = new Date().getFullYear().toString();
  }
};

/* ============================================================================
   INIZIALIZZAZIONE GLOBALE AL CARICAMENTO DEL DOM
   ============================================================================ */
document.addEventListener('DOMContentLoaded', () => {
  initNavbar();
  initMobileMenu();
  initCountUp();
  initRevealOnScroll();
  initTimelineProgress();
  initPricing();
  initTestimonialsCarousel();
  initFAQ();
  initNewsletter();
  initBackToTop();
  initCustomCursor();
  initCopyrightYear();
});

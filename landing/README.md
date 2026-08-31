# 🌌 Nebula Analytics — Landing Page

Landing page ad alte prestazioni, con design da portfolio/Awwwards-adjacent per **Nebula Analytics**, la piattaforma fittizia di analytics in tempo reale progettata per team di prodotto moderni.

Realizzata interamente in **HTML5 semantico**, **CSS3 moderno (senza framework)** e **Vanilla JavaScript modulare**.

---

## 📁 Struttura del Progetto

```
landing/
├── index.html          # Markup semantico con SVG inline, ARIA roles e meta tag SEO/OpenGraph
├── css/
│   └── style.css       # Design system completo con CSS Custom Properties, layout BEM e animazioni
├── js/
│   └── main.js         # Logica interattiva in vanilla JS (IntersectionObserver, count-up, carousel, etc.)
└── README.md           # Documentazione del progetto e scelte di design
```

---

## 🎨 Brand & Design System

### 1. Palette Cromatica Cosmica
- **Background Base**: `#0B0E1A` (nero profondo spaziale)
- **Superfici Glassmorphism**: `#131829` con `backdrop-filter: blur(16px)` e bordi trasparenti `rgba(255, 255, 255, 0.08)`
- **Accento Primario**: Gradiente 135° da `#7C5CFF` (Electric Violet) a `#00D4FF` (Vibrant Cyan)
- **Accenti Secondari**: `#E056FD` (Neon Pink), `#10B981` (Emerald Success)
- **Tipografia**: `#E8EAF6` (testo primario ad alto contrasto), `#9AA3C0` (testo secondario)

### 2. Tipografia
- **Titoli (Headings)**: `Sora` (pesi 600, 700, 800) — geometrico, moderno e d'impatto.
- **Corpo del Testo (Body)**: `Inter` (pesi 300, 400, 500, 600) — leggibilità ottica ottimizzata per schermi ad alta densità.
- **Caricamento**: Google Fonts tramite `<link rel="preconnect">` con `display=swap`.

### 3. Effetti Visivi Avanzati
- **Cosmic Aura Background**: Blob radiali sfuocati (`filter: blur(110px)`) con animazione organica lenta e grid overlay mascherato.
- **Bordo Conico Rotante**: Il piano di abbonamento in evidenza (*Growth*) sfrutta `@property --conic-angle` per un bordo rotante a 360°.
- **Dashboard Mockup in puro CSS/SVG**: Bar chart interattivo con tooltip, sparkline SVG con animazione stroke-dash e feed live in tempo reale.

---

## ⚡ Sezioni Implementate

1. **Navbar Sticky**: Trasparenza adattiva con blur allo scroll (`.scrolled`), scroll-spy per l'evidenziazione automatica dei link di sezione, drawer mobile con transizione e tasto ESC.
2. **Hero Section**: Titolo monumentale con effetto gradient-text, badge pulsing, CTA con hover glow e mockup dashboard interattivo.
3. **Logos Marquee**: Striscia di 6 brand tech con scorrimento infinito fluido in CSS (pausa automatica su hover).
4. **Features (6 Glass Cards)**: Card con icone SVG inline su misura, effetto hover con sollevamento e bagliore radiale.
5. **How It Works (Timeline Verticale)**: 3 step numerati con linea di connessione che si riempie in base alla percentuale di scroll dell'utente.
6. **Pricing Tier con Toggle**: Switch mensile/annuale con sconto del 20%, animazione numerica e salvataggio preferenza in `localStorage`.
7. **Testimonials Slider**: Carousel accessibile con frecce, dots, autoplay a 5s con pausa su hover/focus e supporto swipe touch su dispositivi mobili.
8. **FAQ Accordion**: 5 domande con transizione fluida dell'altezza tramite CSS Grid (`0fr` -> `1fr`) e icone rotanti.
9. **Final CTA**: Box full-width con animazione aurora a 3 blob multicolore.
10. **Footer**: 4 colonne responsive, modulo newsletter con validazione regex inline (`aria-live="polite"`), icone social SVG e copyright dinamico.

---

## 🕹️ Interattività Vanilla JS (`main.js`)

- **IntersectionObserver**:
  - `Reveal-on-scroll` con stagger delay automatico di 80ms tra elementi fratelli.
  - `Count-up` progressivo per le statistiche con funzione di easing `easeOutQuad` e formattazione italiana (`it-IT`).
  - `Scroll-Spy` che attiva le voci di menu corispondenti.
- **Custom Cursor Desktop**: Cursore fluido a doppio livello (punto centrale + anello esterno con interpolazione lineare `lerp`), reattivo agli elementi interattivi (`data-cursor="hover"`).
- **Progress Line Calculation**: Calcolo in tempo reale del completamento dello scroll della timeline.
- **Accessibilità & Riduzione Movimento**: Rispetta nativamente `prefers-reduced-motion: reduce` disattivando le animazioni superflue per garantire comfort e accessibilità.

---

## 🚀 Come visualizzare il progetto

È possibile aprire il file `index.html` direttamente nel browser o avviarlo tramite un semplice server locale:

### Con Python:
```bash
cd landing
python -m http.server 8000
```
Apri poi `http://localhost:8000` nel browser.

### Con Node.js (npx):
```bash
cd landing
npx serve .
```

### Apertura diretta:
Fai doppio click su `landing/index.html` o aprilo con Chrome / Edge / Firefox / Safari.

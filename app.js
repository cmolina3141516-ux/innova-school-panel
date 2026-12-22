const STORE_URL = "https://virtualplanet3.mitiendanube.com/productos/profesores-especialistas-con-i-a-er4s7/";
// Variante «Profesor» de cada uno en Tiendanube: la tienda abre con ese profesor ya escogido
// (sin esto siempre aparece Julián). Si se recrean las variantes en la tienda, actualizar estos números.
const STORE_VARIANTS = {
  "Profesor Julian": "1645336260",
  "Profesor Andres": "1645336261",
  "Profesor Felipe": "1645336262",
  "Profesor Mateo": "1645336263",
  "Miss Emily": "1645336264",
  "Profesora Laura": "1645336265"
};
const storeUrlFor = (teacher) =>
  STORE_VARIANTS[teacher] ? `${STORE_URL}?variant=${STORE_VARIANTS[teacher]}` : STORE_URL;
const WHATSAPP_NUMBER = "573013364867";
const WHATSAPP_MESSAGE = [
  "Hola, solicito acceso a Innova School.",
  "",
  "Nombre:",
  "Grado:",
  "Correo:",
  "Adjunto comprobante de pago."
].join("\n");

const storeLinks = document.querySelectorAll("[data-store-link]");
const whatsappLinks = document.querySelectorAll("[data-whatsapp-link]");
const selectionSummary = document.querySelector("#selectionSummary");
const teacherButtons = document.querySelectorAll("[data-select]");
const selectedTeachers = new Set();

storeLinks.forEach((link) => {
  link.href = storeUrlFor(link.dataset.select);
});

whatsappLinks.forEach((link) => {
  link.href = `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(WHATSAPP_MESSAGE)}`;
});

function renderSelection() {
  if (!selectionSummary) return;

  if (selectedTeachers.size === 0) {
    selectionSummary.textContent = "Ningún profesor seleccionado aún";
    return;
  }

  selectionSummary.textContent = Array.from(selectedTeachers).join(", ");
}

teacherButtons.forEach((button) => {
  button.addEventListener("click", () => {
    const teacher = button.dataset.select;
    const card = button.closest(".teacher-card");

    if (selectedTeachers.has(teacher)) {
      selectedTeachers.delete(teacher);
      card?.classList.remove("is-selected");
      button.textContent = teacher.includes("Profesora") || teacher.includes("Miss")
        ? "Seleccionar profesora"
        : "Seleccionar profesor";
    } else {
      selectedTeachers.add(teacher);
      card?.classList.add("is-selected");
      button.textContent = "Seleccionado";
    }

    renderSelection();
  });
});

renderSelection();

const cursorHalo = document.querySelector(".cursor-halo");
const supportsCursorMotion = window.matchMedia("(pointer: fine)").matches
  && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

if (cursorHalo && supportsCursorMotion) {
  let targetX = -80;
  let targetY = -80;
  let currentX = targetX;
  let currentY = targetY;

  const moveCursorHalo = () => {
    currentX += (targetX - currentX) * 0.2;
    currentY += (targetY - currentY) * 0.2;
    cursorHalo.style.transform = `translate3d(${currentX}px, ${currentY}px, 0) translate(-50%, -50%)`;
    window.requestAnimationFrame(moveCursorHalo);
  };

  window.addEventListener("pointermove", (event) => {
    targetX = event.clientX;
    targetY = event.clientY;
    cursorHalo.classList.add("is-visible");
  }, { passive: true });

  document.documentElement.addEventListener("mouseleave", () => {
    cursorHalo.classList.remove("is-visible");
  });

  document.querySelectorAll("a, button, .learning-stage, .value-card, .teacher-card").forEach((element) => {
    element.addEventListener("pointerenter", () => cursorHalo.classList.add("is-active"));
    element.addEventListener("pointerleave", () => cursorHalo.classList.remove("is-active"));
  });

  moveCursorHalo();
}

const learningStage = document.querySelector(".learning-stage");

if (learningStage && supportsCursorMotion) {
  const depthLayers = learningStage.querySelectorAll("[data-depth]");

  learningStage.addEventListener("pointermove", (event) => {
    const bounds = learningStage.getBoundingClientRect();
    const offsetX = (event.clientX - bounds.left) / bounds.width - 0.5;
    const offsetY = (event.clientY - bounds.top) / bounds.height - 0.5;

    depthLayers.forEach((layer) => {
      const depth = Number(layer.dataset.depth || 1);
      layer.style.setProperty("--stage-x", `${offsetX * 16 * depth}px`);
      layer.style.setProperty("--stage-y", `${offsetY * 12 * depth}px`);
    });
  });

  learningStage.addEventListener("pointerleave", () => {
    depthLayers.forEach((layer) => {
      layer.style.setProperty("--stage-x", "0px");
      layer.style.setProperty("--stage-y", "0px");
    });
  });
}

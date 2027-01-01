// Spanish. What each list is for: ../words.ts.
import type { Words } from "../words";

export const es: Words = {
  ands: ["y", "pero", "entonces"],
  questions: ["cómo", "qué", "por qué", "cuándo", "cuánt[oa]s?", "dónde", "quién(?:es)?", "cuál(?:es)?", "pued(?:e|es|en)", "podría[sn]?", "hay"],
  numbers: ["precio", "presupuesto", "contrato", "plazo", "competidor(?:es)?"],
  objections: [
    "no (?:estoy segur[oa]|creo|veo|necesit(?:o|amos)|me convence|nos sirve|tenemos (?:tiempo|dinero|presupuesto)|es (?:posible|el momento))",
    "demasiado",
    "car[oa]",
    "imposible",
    "nunca",
    "siempre",
    "ahora no",
    "más adelante",
    "ya (?:tenemos|usamos)",
    "el problema es",
    "lo (?:pensaré|pensaremos|vamos a pensar)",
  ],
  offers: [
    String.raw`puedo (?:enviar|presentar|mostrar)\p{L}*`,
    String.raw`podemos (?:enviar|presentar|mostrar)\p{L}*`,
    "te (?:presento|env[ií]o)",
  ],
  money: ["precio", "presupuesto", "cuesta", "cuestan", "pagar", "descuento", "dinero", "dólares", "euros"],
  goodbyes: ["me tengo que ir", "tengo que irme", "gracias por (?:tu|su) tiempo", "última pregunta", "hasta (?:luego|pronto|la próxima)", "adiós"],
};

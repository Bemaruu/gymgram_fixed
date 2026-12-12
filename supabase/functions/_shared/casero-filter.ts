// casero-filter — filtra items exóticos cuando el usuario eligió dieta "casero"
// o es omnívoro sin preferencia. Se usa en generate-nutrition-plan y swap-meal
// para evitar que la IA recomiende ingredientes raros / gourmet / difíciles de
// conseguir en una casa promedio del país del usuario.
//
// Criterio: si `isHomeStyle=true` y el ítem NO está marcado [CASERO] para el
// país, se descarta cuando su nombre matchee la lista de "exóticos".

export function normalizeCaseroName(name: string): string {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

// Palabras / granos / platos que NO son parte de una cocina casera LATAM
// promedio. Lista acotada a lo que estaba ensuciando el plan real (Cereales,
// Grasas, Legumbres, Snacks) + ingredientes gourmet o de dietas étnicas.
const EXOTIC_PATTERNS: RegExp[] = [
  // Granos y pseudocereales raros
  /\b(quinoa|bulgur|farro|espelta|mijo|buckwheat|trigo sarraceno|teff|amaranto|sorgo|sorghum|freekeh|kamut|arrowroot|tapioca|almidon de yuca|cous ?cous|cuscus)\b/,
  // Arroces específicos de otras cocinas
  /\barroz (basmati|arborio|salvaje|para sushi|jazmin|jasmine|carnaroli)\b/,
  // Fideos asiáticos
  /\b(soba|udon|ramen|pho|fideos de arroz|shirataki|rice noodles)\b/,
  // Panes gourmet / panadería fina
  /\b(focaccia|ciabatta|brioche|bagel|baguette|pretzel|grissini)\b/,
  // Proteínas alternativas de dieta asiática/vegana avanzada
  /\b(tofu|tempeh|seitan|edamame|natto|miso|kefir|kimchi)\b/,
  // Verduras y hojas gourmet
  /\b(kale|col rizada|bok choy|pak choi|pak-choi|endibia|radicchio|achicoria|hinojo|rucula|arugula|berro|watercress)\b/,
  // Frutas exóticas
  /\b(pitahaya|pitaya|durian|lychee|litchi|rambutan|jackfruit|carambola|kumquat|caqui|physalis|guanabana|mangostan|yuzu)\b/,
  // Semillas / superalimentos
  /\b(chia|hemp|canamo|psyllium|tahini|maca en polvo|spirulina|espirulina|moringa|camu camu)\b/,
  // Pescados / cortes gourmet
  /\b(halibut|mero|robalo|lubina|dorada|caviar|anguila|pulpo|erizo|vieira|ostiones)\b/,
  // Preparaciones de cocina internacional específica
  /\b(sushi|poke|ramen|pho|wok|falafel|hummus|tabule|tabbouleh|baba ganoush|gyoza|dumpling|bao|tempura|teriyaki|pad thai)\b/,
  // Pastas de legumbres (gourmet "fitness")
  /^pasta de (garbanzo|lenteja|edamame)/,
  // Cereales industriales específicos (marcas azucaradas)
  /\b(chocapic|choco krispis|nesquik cereal|milo cereal|cheerios)\b/,
];

const EXOTIC_RE = new RegExp(EXOTIC_PATTERNS.map((r) => r.source).join('|'));

export function isExoticForHomestyle(rawName: string): boolean {
  return EXOTIC_RE.test(normalizeCaseroName(rawName));
}

// Verdadero si el ítem es apto para dieta casera: marcado [CASERO] para el
// país, o su nombre NO cae en la lista exótica. isCasero debe venir calculado
// con popular_in contra el countryCode del usuario.
export function isPantryStaple(rawName: string, isCasero: boolean): boolean {
  if (isCasero) return true;
  return !isExoticForHomestyle(rawName);
}

// Lista de "básicos universales" para inyectar como ejemplos en el prompt
// cuando la cuota CASERO no alcanza. Se usa como texto, no como filtro.
export const UNIVERSAL_PANTRY_HINTS =
  'pan, arroz blanco, fideos, avena, huevo, pollo, atún, leche, yogur natural, queso, aceite, palta, tomate, lechuga, cebolla, papa, zanahoria, plátano, manzana, naranja, lentejas, porotos';

// daiko/src/utils/instrucciones_cotizar.js
// Clientes nuevos que no saben cómo usar el bot: si el mensaje sólo pide cotizar
// ("cotización", "hola, quiero cotizar?", "¿cómo cotizo?"), se contesta con la
// respuesta predefinida de la cuenta sobre cotizar o, si no hay, con las
// instrucciones fijas. Sin pasar por el clasificador ni por GPT.
// Si trae algo más ("quiero cotizar 5 tornillos"), sigue el flujo normal.

// Sin dependencias de otros módulos de utils para poder pasarlo solo a master
const ACENTOS = new RegExp('[' + String.fromCharCode(0x300) + '-' + String.fromCharCode(0x36f) + ']', 'g');

// Saludos y cortesías que se quitan del principio y del final antes de comparar
const CORTESIAS = [
  'HOLA', 'HOLI', 'BUEN DIA', 'BUENOS DIAS', 'BUENAS TARDES', 'BUENAS NOCHES', 'BUENAS',
  'QUE TAL', 'SALUDOS', 'OYE', 'DISCULPA', 'DISCULPE', 'POR FAVOR', 'PORFA', 'PORFAVOR',
  'GRACIAS', 'MUCHAS GRACIAS'
];
const SALUDOS = ['HOLA', 'HOLI', 'BUEN DIA', 'BUENOS DIAS', 'BUENAS TARDES', 'BUENAS NOCHES', 'BUENAS', 'QUE TAL', 'SALUDOS'];

const PIDE_COTIZAR = [
  // "cotizar", "cotización", "quiero cotizar", "necesito una cotización", "quisiera hacer una cotización"
  /^((YO )?(QUIERO|QUISIERA|NECESITO|DESEO|ME GUSTARIA|PUEDO|SE PUEDE|PARA) )?((HACER|PEDIR|SOLICITAR|SACAR) )?(UNA )?(COTIZAR|COTIZACION|COTIZACIONES)$/,
  // "¿cómo cotizo?", "¿cómo puedo cotizar?", "¿cómo hago una cotización?", "¿cómo le hago para cotizar?"
  /^COMO (COTIZO|COTIZAR|(PUEDO|SE PUEDE|LE HAGO PARA|HAGO PARA) COTIZAR|(HAGO|PIDO|SACO|SOLICITO|PUEDO HACER) (UNA )?COTIZACION)$/,
  /^(COMO FUNCIONA|COMO FUNCIONAS|AYUDA)$/
];

// Se busca con un texto fijo y no con el mensaje: "hola, quiero cotizar" se
// parece más a la respuesta de saludo que a la de cotizar
const QUERY_PREDEFINIDA = '¿Cómo hago una cotización?';

const INSTRUCCIONES =
  '¡Genera tu propia cotización aquí! 🛒\n\n' +
  '1. Escribe el nombre de los artículos que necesitas cotizar.\n' +
  '2. Selecciona los artículos que te interesan utilizando el número o ID e indica las cantidades de piezas que necesitas.\n' +
  '3. ¿Quieres realizar cambios en tu cotización? Puedes escribir:\n' +
  '   • Agregar: "Quiero agregar más productos"\n' +
  '   • Modificar cantidades: "Quiero 8 piezas más del artículo X"\n' +
  '   • Eliminar: "Quiero eliminar el artículo X"\n' +
  '4. Cuando termines, escribe "Envíame mi cotización".';

function quitarCortesias(texto) {
  let resto = texto;
  let saludo = false;
  let cambio = true;
  while (cambio) {
    cambio = false;
    for (const c of CORTESIAS) {
      if (resto === c || resto.startsWith(c + ' ')) {
        resto = resto.slice(c.length).trim();
        if (SALUDOS.includes(c)) saludo = true;
        cambio = true;
      } else if (resto.endsWith(' ' + c)) {
        resto = resto.slice(0, -c.length).trim();
        cambio = true;
      }
    }
  }
  return { resto, saludo };
}

function limpiarTexto(s) {
  return String(s === undefined || s === null ? '' : s)
    .toUpperCase()
    .normalize('NFD')
    .replace(ACENTOS, '')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param {string} mensaje - Mensaje del cliente
 * @returns {{saludo: boolean}|null} null si el mensaje no sólo pide cotizar
 */
function pideCotizar(mensaje) {
  const texto = limpiarTexto(mensaje);
  if (!texto) return null;

  const { resto, saludo } = quitarCortesias(texto);
  if (!PIDE_COTIZAR.some(function (re) { return re.test(resto); })) return null;
  return { saludo };
}

// La respuesta predefinida sólo se usa si habla de cotizar: con el threshold de
// @buscar_predefinidas puede llegar otra de tema distinto (horario, saludo...)
function predefinidaDeCotizar(resultado) {
  if (!resultado || !resultado.resolved) return null;
  const item = (resultado.items || []).find(function (i) {
    const titulo = limpiarTexto(`${i.title || ''} ${(i.metadata && i.metadata.short_code) || ''}`);
    return i.content && !titulo.includes('SALUDO') && limpiarTexto(`${titulo} ${i.content}`).includes('COTIZ');
  });
  return item || null;
}

/**
 * Instrucciones para quien sólo pide cotizar. Primero busca una respuesta
 * predefinida de la cuenta sobre cotizar; si no hay, usa el texto fijo.
 *
 * @param {string}   mensaje            - Mensaje del cliente
 * @param {Function} buscarPredefinida  - async (query) => resultado de @buscar_predefinidas
 * @param {Function} limpiarContenido   - (item) => content sin el título duplicado
 * @returns {Promise<string|null>} null si el mensaje no sólo pide cotizar
 */
async function instruccionesSiPideCotizar(mensaje, buscarPredefinida, limpiarContenido) {
  const pedido = pideCotizar(mensaje);
  if (!pedido) return null;

  let texto = INSTRUCCIONES;
  if (buscarPredefinida) {
    try {
      const item = predefinidaDeCotizar(await buscarPredefinida(QUERY_PREDEFINIDA));
      const contenido = item && (limpiarContenido ? limpiarContenido(item) : item.content);
      if (contenido && contenido.trim()) {
        console.log(`📋 Instrucciones para cotizar desde respuesta predefinida: "${item.title || item.metadata?.short_code || ''}"`);
        texto = contenido.trim();
      } else {
        console.log('ℹ️ Sin respuesta predefinida sobre cotizar, se usan las instrucciones fijas');
      }
    } catch (error) {
      console.error('❌ Error buscando respuesta predefinida para cotizar, se usan las instrucciones fijas:', error.message);
    }
  }

  // No saludar dos veces si la predefinida ya empieza con "Hola"
  if (pedido.saludo && !limpiarTexto(texto).startsWith('HOLA')) texto = `¡Hola! ${texto}`;
  return texto;
}

module.exports = {
  instruccionesSiPideCotizar,
  pideCotizar,
  INSTRUCCIONES
};

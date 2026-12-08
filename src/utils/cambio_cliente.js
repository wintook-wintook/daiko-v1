// daiko/src/utils/cambio_cliente.js
// Modo vendedor (/cotizar): pasar la cotización actual a otro cliente, conservando el
// carrito y el folio (cart/{id}/changeCustomer, claudedev/api_daiko_cambiar_cliente.md).
//
// Lo maneja el código paso a paso con el estado en Redis (cambio_cliente), sin GPT:
//   nombre     → se espera el nombre del cliente
//   elegir     → se mostró la lista de clientes encontrados
//   confirmar  → "¿Paso la cotización X de A a B?"
//   sin_precio → el CRM rechazó el cambio por artículos sin precio: "¿Los quito?"
// Sólo se pasa la cotización si el vendedor la menciona ("cambia la cotización de cliente")
// y hay carrito activo; sin carrito avisa. "Cambiar de cliente" sólo cambia el cliente con
// el que se trabaja, sin llamar a la API, y suelta el carrito activo (es del anterior).
// En el estado, "pasar" dice cuál de los dos es.
// Si la respuesta no es para este flujo, se regresa null y sigue el flujo normal.

// Sin dependencias de otros módulos de utils: todo lo externo llega en "deps"
const ACENTOS = new RegExp('[' + String.fromCharCode(0x300) + '-' + String.fromCharCode(0x36f) + ']', 'g');

function limpiarTexto(s) {
  return String(s === undefined || s === null ? '' : s)
    .toUpperCase()
    .normalize('NFD')
    .replace(ACENTOS, '')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CORTESIA = '(?:(?:QUIERO|QUISIERA|PUEDES|PODRIAS|POR FAVOR|FAVOR DE|AHORA|OYE|AYUDAME A|NECESITO|MEJOR|ENTONCES|NO) )*';
const VERBOS = '(?:CAMBIA|CAMBIAR|CAMBIALA|CAMBIALO|CAMBIALE|PASA|PASAR|PASALA|PASALO|PASAMELA|MUEVE|MOVER|MUEVELA|MUEVELO|TRANSFIERE|TRANSFERIR|TRANSFIERELA|ASIGNA|ASIGNAR|ASIGNALA|ASIGNALO)';

// "cambia la cotización a López", "pasa el carrito al cliente Abarrotes Mary",
// "cambia el cliente de la cotización a López", "cambia el carrito de cliente",
// "cámbiale el cliente al carrito", "cambiar cliente"
const PEDIDO_CON_OBJETO = new RegExp(
  '^' + CORTESIA + VERBOS +
  '(?: (?:LA|EL|ESTA|ESTE|MI|TU))? (COTIZACION|CARRITO|CLIENTE)' +
  '(?: (?:DE LA COTIZACION|DE ESTA COTIZACION|DEL CARRITO|DE ESTE CARRITO|AL CARRITO|A LA COTIZACION|DE CLIENTE|DE LA|DEL))?' +
  '(?: (?:A|AL|PARA|CON)(?: (?:EL|LA))?(?: CLIENTE)? (.+))?$'
);
// "cambiar de cliente", "cambio de cliente", "cambia de cliente el carrito", "otro cliente"
const PEDIDO_SIN_NOMBRE = new RegExp(
  '^' + CORTESIA + '(?:(?:CAMBIAR|CAMBIA|CAMBIO|CAMBIEMOS) (?:DE )?CLIENTE' +
  '(?: (?:A |DE )?(?:LA COTIZACION|EL CARRITO|ESTA COTIZACION|ESTE CARRITO|AL CARRITO))?' +
  '|(?:TRABAJAR CON |USAR )?OTRO CLIENTE)$'
);

// "pasa el carrito a pedido" no es un cliente
const NO_SON_CLIENTES = ['PEDIDO', 'ORDEN', 'VENTA', 'FACTURA', 'PDF', 'NOTA', 'REMISION', 'COTIZACION', 'CARRITO', 'OTRO', 'OTRA'];

// Pidió pasar una cotización ("cambia la cotización de cliente") y no sólo cambiar de cliente
function mencionaCotizacion(texto) {
  return /(^| )(COTIZACION|CARRITO)( |$)/.test(texto);
}

/**
 * ¿El vendedor pidió pasar la cotización a otro cliente?
 * @returns {{nombre: string|null, cotizacion: boolean}|null} nombre = lo que escribió del
 *   cliente, null si no lo dijo; cotizacion = mencionó la cotización o el carrito
 */
function pidioCambio(mensaje) {
  const texto = limpiarTexto(mensaje);
  if (!texto) return null;
  if (PEDIDO_SIN_NOMBRE.test(texto)) return { nombre: null, cotizacion: mencionaCotizacion(texto) };

  const m = texto.match(PEDIDO_CON_OBJETO);
  if (!m) return null;
  const [, , resto] = m;
  let nombre = resto ? resto.trim() : null;
  // "cambia el carrito" sin más puede ser cambiar de carrito: sin la palabra "cliente" hace falta el nombre
  const mencionaCliente = /(^| )CLIENTE( |$)/.test(texto);
  // Sin el nombre: "pasa la cotización a Carritos López" no cuenta por el nombre del cliente
  const cotizacion = mencionaCotizacion(nombre ? texto.slice(0, texto.length - nombre.length) : texto);

  // "pasa la cotización a otro cliente": sí es el pedido, sólo falta el nombre
  if (nombre && /^OTRO( CLIENTE)?$/.test(nombre)) return { nombre: null, cotizacion };
  if (nombre && NO_SON_CLIENTES.includes(nombre.split(' ')[0])) return null;
  // "pasa el carrito a 5502" es otro carrito; un ID de cliente lleva la palabra "cliente"
  if (nombre && /^\d+$/.test(nombre) && !mencionaCliente) return null;
  if (!nombre && !mencionaCliente) return null;

  return { nombre, cotizacion };
}

const SI = ['SI', 'S', 'CLARO', 'OK', 'OKAY', 'DALE', 'CORRECTO', 'ADELANTE', 'HAZLO', 'CONFIRMO', 'YES', 'VA', 'SALE', 'DE ACUERDO', 'ESTA BIEN'];
const NO = ['NO', 'N', 'CANCELA', 'CANCELAR', 'MEJOR NO', 'NEL', 'NOP', 'NEGATIVO', 'DEJALO ASI', 'DEJALO'];

function respuestaSiNo(mensaje) {
  const texto = limpiarTexto(mensaje).replace(/ (POR FAVOR|GRACIAS)$/, '');
  if (SI.includes(texto)) return 'si';
  if (NO.includes(texto)) return 'no';
  return null;
}

const ORDINALES = ['PRIMERO', 'SEGUNDO', 'TERCERO', 'CUARTO', 'QUINTO', 'SEXTO', 'SEPTIMO', 'OCTAVO', 'NOVENO', 'DECIMO'];

function textoDeEleccion(mensaje) {
  return limpiarTexto(mensaje)
    .replace(/^(?:(?:EL|LA|LO|AL|A|CON|PARA|NUMERO|OPCION|ID|CLIENTE|ES|QUIERO|DAME) )+/, '')
    .replace(/ (?:POR FAVOR|GRACIAS|DE LA LISTA|CLIENTE|OPCION)$/, '')
    .trim();
}

// PRIMERO, PRIMER, PRIMERA (y "la última")
function posicionOrdinal(texto, total) {
  const i = ORDINALES.findIndex(function (o) { return texto === o || texto === o.slice(0, -1) || texto === o.slice(0, -1) + 'A'; });
  if (i >= 0) return i;
  if (texto === 'ULTIMO' || texto === 'ULTIMA') return total - 1;
  return -1;
}

// "2", "el segundo", "al segundo", "la primera", "opción 2", "ID 1234" o parte del nombre si sólo coincide uno
function elegirOpcion(mensaje, opciones) {
  const texto = textoDeEleccion(mensaje);
  if (!texto) return null;

  if (/^\d+$/.test(texto)) {
    const n = parseInt(texto, 10);
    if (n >= 1 && n <= opciones.length) return opciones[n - 1];
    return opciones.find(function (o) { return String(o.CLIENTE_ID) === texto; }) || null;
  }

  const posicion = posicionOrdinal(texto, opciones.length);
  if (posicion >= 0) return opciones[posicion] || null;

  if (texto.length < 3) return null;
  const coinciden = opciones.filter(function (o) { return limpiarTexto(o.NOMBRE).includes(texto); });
  return coinciden.length === 1 ? coinciden[0] : null;
}

// "el quinto" con 3 opciones o "7": quiso elegir de la lista y no coincide. No se suelta a
// GPT, que tomaría el ID de la lista vieja del historial (log 07dic: "al segundo" → carrito 621)
function intentoDeEleccion(mensaje, total) {
  const texto = textoDeEleccion(mensaje);
  return /^\d+$/.test(texto) || posicionOrdinal(texto, total) >= 0;
}

function nombreCliente(c) {
  return (c && (c.NOMBRE || ('ID ' + c.CLIENTE_ID))) || 'el cliente actual';
}

// El CRM manda CLI_PRO con espacios: 'P   '
function esProspecto(c) {
  return Boolean(c) && String(c.CLI_PRO || '').trim() === 'P';
}

function etiquetaCliente(c) {
  return nombreCliente(c) + (esProspecto(c) ? ' (prospecto)' : '');
}

function laCotizacion(folio) {
  return folio ? `la cotización ${folio}` : 'la cotización';
}

// Sólo lo necesario para trabajar con el cliente (buscarcliente2 usa CLIENTE_ID, MONEDA_ID y VENDEDOR_ID)
function resumenCliente(c) {
  return { CLIENTE_ID: c.CLIENTE_ID, NOMBRE: c.NOMBRE, CLI_PRO: String(c.CLI_PRO || '').trim(), MONEDA_ID: c.MONEDA_ID, VENDEDOR_ID: c.VENDEDOR_ID };
}

function preguntarNombre(contexto) {
  return {
    texto: contexto.pasar
      ? `¿A qué cliente le paso ${laCotizacion(contexto.folio)}? Escribe su nombre.`
      : '¿Con qué cliente quieres trabajar? Escribe su nombre.',
    estado: { paso: 'nombre', pasar: contexto.pasar }
  };
}

// Sólo cambia el cliente de trabajo. El carrito activo es del cliente anterior: se suelta
// para no agregarle artículos pensando que es del nuevo
async function trabajarCon(cliente, contexto, deps) {
  await deps.guardarCliente(resumenCliente(cliente));
  let aviso = '';
  if (contexto.carritoId) {
    await deps.soltarCarrito();
    aviso = ` ${laCotizacion(contexto.folio).replace(/^l/, 'L')} sigue a nombre de ${nombreCliente(contexto.clienteActual)}; ya no es tu carrito activo.`;
  }
  return { texto: `Listo, ahora trabajamos con ${etiquetaCliente(cliente)}.${aviso} ¿Qué deseas hacer?`, estado: null };
}

function preguntarConfirmacion(cliente, contexto) {
  return {
    texto: `¿Paso ${laCotizacion(contexto.folio)} de ${nombreCliente(contexto.clienteActual)} a ${etiquetaCliente(cliente)}? ` +
      'Los precios se recalculan con los de ese cliente. Responde sí o no.',
    estado: { paso: 'confirmar', pasar: true, cliente: resumenCliente(cliente) }
  };
}

// Ya elegido el cliente: pasar la cotización se confirma; cambiar de cliente es directo
function siguientePasoCon(cliente, contexto, deps) {
  return contexto.pasar ? preguntarConfirmacion(cliente, contexto) : trabajarCon(cliente, contexto, deps);
}

async function buscarYOfrecer(nombre, contexto, deps) {
  const resultado = /^\d+$/.test(limpiarTexto(nombre))
    ? await deps.buscarClientePorId(limpiarTexto(nombre))
    : await deps.buscarClientes(nombre);

  if (!resultado || !resultado.success) {
    return {
      texto: `No pude buscar clientes en este momento${resultado && resultado.message ? ': ' + resultado.message : ''}. Intenta de nuevo en unos minutos.`,
      estado: null
    };
  }

  const actualId = contexto.clienteActual && String(contexto.clienteActual.CLIENTE_ID);
  const opciones = (resultado.data || []).filter(function (c) { return c && c.CLIENTE_ID && String(c.CLIENTE_ID) !== actualId; });

  if (opciones.length === 0) {
    const soloActual = (resultado.data || []).some(function (c) { return c && String(c.CLIENTE_ID) === actualId; });
    return {
      texto: soloActual
        ? `Solo encontré a ${nombreCliente(contexto.clienteActual)}, que es el cliente con el que ya trabajas. Escribe otro nombre.`
        : `No encontré clientes con "${nombre}". Escribe otro nombre.`,
      estado: { paso: 'nombre', pasar: contexto.pasar }
    };
  }

  if (opciones.length === 1) return siguientePasoCon(opciones[0], contexto, deps);

  const lista = opciones.map(function (c, i) { return `${i + 1}) ID: ${c.CLIENTE_ID} - ${etiquetaCliente(c)}`; }).join('\n');
  const pregunta = contexto.pasar ? `¿A cuál le paso ${laCotizacion(contexto.folio)}?` : '¿Con cuál quieres trabajar?';
  return { texto: `${lista}\n\n${pregunta}`, estado: { paso: 'elegir', pasar: contexto.pasar, opciones: opciones.map(resumenCliente) } };
}

async function ejecutarCambio(cliente, contexto, deps, quitados) {
  const resultado = await deps.cambiarCliente(contexto.carritoId, cliente.CLIENTE_ID);
  const prefijo = quitados && quitados.length ? `Quité de la cotización: ${quitados.join(', ')}.\n` : '';

  if (!resultado || !resultado.success) {
    const sinPrecio = (resultado && resultado.articulosSinPrecio) || [];
    // Si ya se quitaron una vez y vuelve a fallar, no se pregunta de nuevo
    if (sinPrecio.length > 0 && !quitados) {
      const lista = sinPrecio.map(function (a) { return `- ID: ${a.articulo_id} - ${a.nombre}`; }).join('\n');
      return {
        texto: `No pude pasar ${laCotizacion(contexto.folio)} a ${nombreCliente(cliente)}: estos artículos no tienen precio para ese cliente:\n${lista}\n\n` +
          '¿Los quito de la cotización y lo vuelvo a intentar? Responde sí o no.',
        estado: { paso: 'sin_precio', pasar: true, cliente, articulos: sinPrecio }
      };
    }
    return {
      texto: `${prefijo}No pude pasar ${laCotizacion(contexto.folio)} a ${nombreCliente(cliente)}: ${(resultado && resultado.message) || 'error desconocido'}`,
      estado: null
    };
  }

  // El CRM puede haber puesto otra moneda o vendedor: se toman del carrito ya cambiado
  const carrito = await deps.verCarrito(contexto.carritoId);
  const importe = (carrito && carrito.success && carrito.data && carrito.data.importeCarrito) || {};
  const datos = Object.assign({}, cliente);
  if (importe.MONEDA_ID) datos.MONEDA_ID = importe.MONEDA_ID;
  if (importe.VENDEDOR_ID) datos.VENDEDOR_ID = importe.VENDEDOR_ID;
  await deps.guardarCliente(datos);

  const detalle = carrito && carrito.success ? deps.formatearCarrito(carrito) : null;
  return {
    texto: `${prefijo}Listo, ${laCotizacion(contexto.folio)} ahora está a nombre de ${etiquetaCliente(cliente)}.` +
      (detalle ? ` Los precios se recalcularon con los de ese cliente:\n\n${detalle}` : ''),
    estado: null
  };
}

async function quitarSinPrecioYReintentar(estado, contexto, deps) {
  const carrito = await deps.verCarrito(contexto.carritoId);
  const partidas = carrito && carrito.success && carrito.data && Array.isArray(carrito.data.Carrito) ? carrito.data.Carrito : [];
  const quitados = [];

  for (const a of estado.articulos) {
    const partida = partidas.find(function (p) { return String(p.ARTICULO_ID) === String(a.articulo_id); });
    if (!partida) continue;  // Ya no está en el carrito
    const resultado = await deps.quitarArticulo(contexto.carritoId, a.articulo_id, partida.UNIDADES);
    if (!resultado || resultado.success === false || resultado.error === true) {
      return {
        texto: `${quitados.length ? `Quité de la cotización: ${quitados.join(', ')}.\n` : ''}No pude quitar ${a.nombre}: ${(resultado && resultado.message) || 'error desconocido'}. El cliente no se cambió.`,
        estado: null
      };
    }
    quitados.push(a.nombre);
  }

  return ejecutarCambio(estado.cliente, contexto, deps, quitados);
}

/**
 * Empieza el cambio cuando el vendedor lo pide.
 *
 * @param {{nombre: string|null, cotizacion: boolean}} pedido - Resultado de pidioCambio
 * @param {object} contexto - { carritoId, folio, clienteActual }
 * @param {object} deps - { buscarClientes, buscarClientePorId, cambiarCliente, quitarArticulo,
 *                          verCarrito, formatearCarrito, guardarCliente, soltarCarrito }
 * @returns {Promise<{texto: string, estado: object|null}>}
 */
async function iniciarCambio(pedido, contexto, deps) {
  // Pidió pasar una cotización pero no hay ninguna elegida: cambiar sólo el cliente de
  // trabajo no es lo que pidió, y la lista de carritos que vio es del cliente anterior
  if (pedido.cotizacion && !contexto.carritoId) {
    return {
      texto: 'No tienes una cotización seleccionada. Primero elige cuál quieres pasar (por ejemplo, "muéstrame mis carritos" y luego "el segundo") y después pídeme el cambio de cliente.',
      estado: null
    };
  }
  const ctx = Object.assign({}, contexto, { pasar: Boolean(pedido.cotizacion) });
  if (!pedido.nombre) return preguntarNombre(ctx);
  return buscarYOfrecer(pedido.nombre, ctx, deps);
}

/**
 * Sigue el cambio con la respuesta del vendedor.
 *
 * @returns {Promise<{texto: string, estado: object|null}|null>} null si el mensaje no es para este flujo
 */
async function continuarCambio(estado, mensaje, contexto, deps) {
  if (!estado || !mensaje || !mensaje.trim()) return null;
  // Un pedido nuevo ("mejor pásala a Pérez") empieza de nuevo
  if (pidioCambio(mensaje)) return null;

  const siNo = respuestaSiNo(mensaje);
  // Si mientras tanto se perdió el carrito, ya no hay cotización que pasar
  const ctx = Object.assign({}, contexto, { pasar: Boolean(estado.pasar) && Boolean(contexto.carritoId) });

  if (estado.paso === 'nombre') {
    if (siNo === 'no') return { texto: 'Listo, no cambié el cliente.', estado: null };
    return buscarYOfrecer(mensaje.trim(), ctx, deps);
  }

  if (estado.paso === 'elegir') {
    if (siNo === 'no') return { texto: 'Listo, no cambié el cliente.', estado: null };
    const opciones = estado.opciones || [];
    const elegido = elegirOpcion(mensaje, opciones);
    if (elegido) return siguientePasoCon(elegido, ctx, deps);
    if (intentoDeEleccion(mensaje, opciones.length)) {
      return { texto: `No encontré esa opción en la lista. Responde con un número del 1 al ${opciones.length}.`, estado };
    }
    return null;
  }

  if ((estado.paso === 'confirmar' || estado.paso === 'sin_precio') && !contexto.carritoId) {
    return siNo === 'si' ? trabajarCon(estado.cliente, ctx, deps) : null;
  }

  if (estado.paso === 'confirmar') {
    if (siNo === 'si') return ejecutarCambio(estado.cliente, contexto, deps);
    if (siNo === 'no') return { texto: `Listo, ${laCotizacion(contexto.folio)} sigue a nombre de ${nombreCliente(contexto.clienteActual)}.`, estado: null };
    return null;
  }

  if (estado.paso === 'sin_precio') {
    if (siNo === 'si') return quitarSinPrecioYReintentar(estado, contexto, deps);
    if (siNo === 'no') return { texto: `Listo, no cambié el cliente. ${laCotizacion(contexto.folio).replace(/^l/, 'L')} sigue a nombre de ${nombreCliente(contexto.clienteActual)}.`, estado: null };
    return null;
  }

  return null;
}

module.exports = {
  pidioCambio,
  iniciarCambio,
  continuarCambio
};

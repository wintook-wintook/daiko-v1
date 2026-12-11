// daiko/src/tools/chatwoot.js
// DAIKO V25.0 - Arquitectura Multi-Prompt con Router

const OpenAI = require('openai');
require('dotenv').config();

const axios = require('axios');
const FormData  = require('form-data');

const carts = new Map(); // userId -> cart items
const orders = new Map(); // orderId -> order details
const conversations = new Map(); // userId -> conversation history

const { openaiConfig, systemPrompt } = require('../config/openai_prompt');
const { functionDefinitions, executeFunctionCall, TOOL_BUSCAR_NUMERO_PARTE_EXTERNO } = require('../tools/openai_tools');
const {buscarcliente, buscarcliente2, crearProspecto, actualizarObservaciones, runWithCrmContext, setFiltroExistenciaContext, verCarrito} = require('../utils/crm');
const { getApiData } = require('../utils/functions');
const { instruccionesSiPideCotizar } = require('../utils/instrucciones_cotizar');
const { buscarClientesPorNombre, buscarClientePorIdLocal, cambiarClienteCarrito, agregarAlCarrito } = require('../utils/crm');
const { formatearCarritoTexto } = require('../tools/openai_tools');
const { pidioCambio, iniciarCambio, continuarCambio } = require('../utils/cambio_cliente');
let urlWA = process.env.CHATWOOT_URL; // 'https://app.chatzeus.com/';

// Chatwoot puede enviar `instance_url` dentro del payload del webhook (URL de la
// instancia que originó el mensaje). Si viene, se usa esa; si no, se cae a urlWA.
function resolverUrlBase(instanceUrl) {
  if (!instanceUrl) return urlWA;
  return instanceUrl.endsWith('/') ? instanceUrl : `${instanceUrl}/`;
}

// ============================================================
// CONTROL DE TAMAÑO DEL REQUEST A GPT (límite TPM de la org)
// ============================================================
const MAX_TOKENS_ESTIMADOS = 20000;
const MAX_DESCRIPCIONES_RECORTE = 40;
const MAX_CARACTERES_TOOL = 20000; // ~5k tokens por resultado de tool
// Paso 3 solo actúa cerca del límite real de gpt-4o (30k TPM): ahí el request
// fallaría de todos modos, así que recortar no le quita nada a un request que sí pasaba
const MAX_TOKENS_ULTIMO_RECURSO = 28000;

// Aproximación barata (~4 caracteres por token); suficiente para decidir si recortar
function estimarTokens(messages) {
  return Math.ceil(JSON.stringify(messages).length / 4);
}

// Reduce mensajes 'tool' ya consumidos por GPT hasta quedar bajo el umbral.
// Paso 1: compacta tools de iteraciones anteriores (todas menos el último bloque de tools).
// Paso 2: si aún excede, recorta descripciones_completas de los tools restantes.
function compactarHistorialTools(input) {
  let tokens = estimarTokens(input);
  if (tokens <= MAX_TOKENS_ESTIMADOS) return tokens;

  // Último bloque de tools = los tool messages posteriores al último assistant con tool_calls
  let inicioUltimoBloque = input.length;
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i].role === 'assistant' && input[i].tool_calls) { inicioUltimoBloque = i + 1; break; }
  }

  const compactar = (msg, soloRecortar) => {
    let parsed;
    try { parsed = JSON.parse(msg.content); } catch (e) { return; }
    if (!parsed || typeof parsed !== 'object') return;
    if (soloRecortar) {
      if (Array.isArray(parsed.descripciones_completas) && parsed.descripciones_completas.length > MAX_DESCRIPCIONES_RECORTE) {
        parsed.descripciones_completas = parsed.descripciones_completas.slice(0, MAX_DESCRIPCIONES_RECORTE);
        msg.content = JSON.stringify(parsed);
      }
      return;
    }
    const resumen = { success: parsed.success };
    if (parsed.message !== undefined) resumen.message = parsed.message;
    if (parsed.total_disponibles !== undefined) resumen.total_disponibles = parsed.total_disponibles;
    if (parsed.data !== undefined) resumen.data = parsed.data;
    msg.content = JSON.stringify(resumen);
  };

  for (let i = 0; i < inicioUltimoBloque; i++) {
    if (input[i].role === 'tool') compactar(input[i], false);
  }
  tokens = estimarTokens(input);
  if (tokens > MAX_TOKENS_ESTIMADOS) {
    for (let i = 0; i < input.length; i++) {
      if (input[i].role === 'tool') compactar(input[i], true);
    }
    tokens = estimarTokens(input);
  }
  // Paso 3 (último recurso): un solo resultado enorme (ej. base64, listados gigantes)
  // se reemplaza por su resumen mínimo, incluso si es del último bloque
  if (tokens > MAX_TOKENS_ULTIMO_RECURSO) {
    for (let i = 0; i < input.length; i++) {
      const msg = input[i];
      if (msg.role !== 'tool' || typeof msg.content !== 'string' || msg.content.length <= MAX_CARACTERES_TOOL) continue;
      let parsed = {};
      try { parsed = JSON.parse(msg.content) || {}; } catch (e) { /* contenido no JSON */ }
      const resumen = { success: parsed.success, message: parsed.message, nota: 'Resultado recortado por tamaño' };
      // ver_carrito / asignar_carrito: el texto del carrito es lo que GPT usa para responder
      if (typeof parsed.texto_formateado === 'string' && parsed.texto_formateado.length <= MAX_CARACTERES_TOOL) {
        resumen.texto_formateado = parsed.texto_formateado;
      }
      msg.content = JSON.stringify(resumen);
    }
    tokens = estimarTokens(input);
  }
  console.log(`📏 Historial compactado por tamaño: ~${tokens} tokens estimados`);
  return tokens;
}

// ============================================================
// ERRORES DE OPENAI (429 TPM) - mensajes al cliente + nota privada
// ============================================================
const MSG_RATE_LIMIT = 'Se perdió conexión con OpenAI, favor de esperar un momento para volver a hacer la consulta.';
const MSG_RECONEXION = 'Conexión restablecida, puede intentar de nuevo.';
const MSG_REQUEST_GRANDE = 'Tu consulta es demasiado extensa para procesarla. Por favor, intenta con una búsqueda más específica.';
const MSG_ERROR_GENERICO = 'Disculpa, tuve un problema técnico procesando tu mensaje.';

// conversation_id -> timer del aviso "Conexión restablecida" (evita avisos duplicados)
const avisosReconexion = new Map();

function clasificarErrorOpenAI(error) {
  const msg = (error && error.message) || '';
  if (error && error.status === 429) {
    if (/request too large/i.test(msg)) return 'REQUEST_GRANDE';
    if (/rate limit reached/i.test(msg) || error.code === 'rate_limit_exceeded') return 'RATE_LIMIT';
  }
  return 'OTRO';
}

// Segundos de espera sugeridos por OpenAI (headers o texto del error); fallback 30s
function segundosReintento(error) {
  const headers = (error && error.headers) || {};
  const leer = (k) => (typeof headers.get === 'function' ? headers.get(k) : headers[k]);
  const ms = parseFloat(leer('retry-after-ms'));
  if (!isNaN(ms) && ms > 0) return ms / 1000;
  const seg = parseFloat(leer('retry-after'));
  if (!isNaN(seg) && seg > 0) return seg;
  const match = ((error && error.message) || '').match(/try again in ([\d.]+)\s*s/i);
  if (match) return parseFloat(match[1]);
  return 30;
}

async function notificarErrorProcesamiento(webhookData, error) {
  const { token, account_id, conversation_id, instance_url } = webhookData;
  const tipo = clasificarErrorOpenAI(error);
  const mensajeCliente = tipo === 'RATE_LIMIT' ? MSG_RATE_LIMIT
    : tipo === 'REQUEST_GRANDE' ? MSG_REQUEST_GRANDE
    : MSG_ERROR_GENERICO;

  const yaAvisado = tipo === 'RATE_LIMIT' && avisosReconexion.has(conversation_id);
  try {
    if (!yaAvisado) {
      await sendMessage(token, account_id, conversation_id, mensajeCliente, '', false, instance_url);
    }
    await sendMessage(token, account_id, conversation_id, `Error al procesar mensaje: ${error.message}`, '', true, instance_url);
  } catch (e) {
    console.error('❌ No se pudo notificar el error en Chatwoot:', e.message);
  }

  if (tipo === 'RATE_LIMIT' && !yaAvisado) {
    const espera = Math.ceil((segundosReintento(error) + 2) * 1000);
    console.log(`⏳ Rate limit OpenAI: aviso de reconexión en ${espera}ms (conv ${conversation_id})`);
    const timer = setTimeout(async () => {
      avisosReconexion.delete(conversation_id);
      try {
        await sendMessage(token, account_id, conversation_id, MSG_RECONEXION, '', false, instance_url);
      } catch (e) {
        console.error('❌ No se pudo enviar aviso de reconexión:', e.message);
      }
    }, espera);
    avisosReconexion.set(conversation_id, timer);
  }
}

const UserContext = require('../utils/userContext');
const { corregirProductosEnRespuesta } = require('../utils/validar_productos_respuesta');
const {
  debeTratarseComoBusqueda,
  accionAdmiteGuia,
  cantidadPedida,
  detectarAgregadoAmbiguo,
  detectarFaltaPartida,
  reabrirGuia,
  memoriaDeGuia,
  registrarBusqueda,
  hayProductos,
  iniciarGuia,
  procesarRespuesta,
  guardarResultadoGuia
} = require('../utils/busqueda_guiada');
const { instruccionDelCliente } = require('../utils/notas_partida');

// Tools que escriben observaciones en una partida del carrito
const TOOLS_CON_NOTA = ['agregar_al_carrito', 'crear_nuevo_carrito', 'agregar_varios_articulos_al_carrito', 'crear_nuevo_carrito_con_varios_articulos', 'actualizar_articulo_del_carrito'];

// ============================================================
// V25.0 - FASE 3: Servicios de Clasificación y Router
// ============================================================
const {
  clasificarIntencion,
  confianzaSuficiente,
  requiereFallbackPromptCompleto,
  preClasificarPorKeywords
} = require('../services/clasificador_service');

const {
  enrutarSolicitud,
  filtrarTools
} = require('../services/router_service');

const {
  resolverParametrosClasificador
} = require('../services/referencia_service');

const { ejecutarQueryComando } = require('../utils/query_commands');
const { buildRefaccionesPrompt } = require('../prompts/refacciones_prompt');
const {
  extraerListaDeImagen,
  extraerListaDeExcel,
  buscarItemsLista,
  agregarEncontradosAlCarrito,
  formatearRespuestaImagen,
  mensajePideCarrito,
  esImagenAdjunta,
  esExcelAdjunto,
  esAudioAdjunto,
  descargarArchivo
} = require('../utils/imagen_service');

// Feature toggle para activación gradual
const USAR_MULTI_PROMPT = process.env.USAR_MULTI_PROMPT === 'true' || false;

// ============================================================
// CACHE EN MEMORIA - Hooks y API key (TTL 5 minutos)
// Evita llamadas HTTP repetidas a Chatwoot API
// ============================================================
const apiCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos

function getCached(key) {
  const entry = apiCache.get(key);
  if (entry && Date.now() - entry.timestamp < CACHE_TTL_MS) {
    return entry.data;
  }
  apiCache.delete(key);
  return null;
}

function setCache(key, data) {
  apiCache.set(key, { data, timestamp: Date.now() });
}

var Readable    = require('stream').Readable;
const { Buffer } = require('buffer');

let fuenteWeb ="Fuente: WEB";

// ============================================================
// TYPING INDICATOR - Muestra "escribiendo..." en Chatwoot
// ============================================================
async function toggleTyping(token, account_id, conversation_id, status = 'on', instanceUrl) {
  try {
    await getApiData({
      method: 'post',
      url: `${resolverUrlBase(instanceUrl)}api/v1/accounts/${account_id}/conversations/${conversation_id}/toggle_typing_status`,
      headers: { api_access_token: token },
      data: { typing_status: status },
      timeout: 3000
    });
  } catch (err) {
    // Fail silently - typing indicator is cosmetic
    console.warn(`⚠️ toggleTyping(${status}) falló:`, err.message);
  }
}

function extraerDatosWebhook(webhookData) {
    try {
      // Extraer información del webhook de Chatwoot
      const conversationId = webhookData.conversation && webhookData.conversation.id;
      const messageContent = webhookData.content;
      const senderId = webhookData.sender && webhookData.sender.id;
      const senderName = webhookData.sender && webhookData.sender.name;
      const messageType = webhookData.message_type;
      const inboxId = webhookData.inbox && webhookData.inbox.id;
      const inboxName = webhookData.inbox && webhookData.inbox.name;
      const attachments = webhookData.attachments || [];

      return {
        success: true,
        data: {
          conversationId,
          messageContent,
          senderId,
          senderName,
          messageType,
          inboxId,
          inboxName,
          attachments
        },
        message: "Datos extraídos correctamente del webhook"
      };
    } catch (error) {
      return {
        success: false,
        message: `Error al extraer datos del webhook: ${error.message}`
      };
    }
  }
  
// ============================================================
// WIZARD /+prospecto - Helpers
// ============================================================

function validarNombre(input) {
  if (!input || input.trim().length < 3) return false;
  return /[a-záéíóúüñA-ZÁÉÍÓÚÜÑA-Z]/.test(input);
}

function validarTelefono(tel) {
  const digitos = (tel || '').replace(/\D/g, '');
  return digitos.length >= 10 && digitos.length <= 15;
}

function formatearResumenProspecto(datos) {
  return (
    'Resumen:\n' +
    `• Nombre de la organización: ${datos.nombre_prospecto}\n` +
    `• Nombre del contacto: ${datos.nombre_contacto}\n` +
    `• Celular: ${datos.celular}\n` +
    `• Teléfono de oficina: ${datos.telefono_oficina || 'No proporcionado'}\n\n` +
    '¿Los datos son correctos? Responde *sí* para confirmar o *no* para cancelar.'
  );
}

async function procesarWizardImagenNotas(wizardState, messageContent, userContext) {
  const inputLower = messageContent.trim().toLowerCase();
  const { noEncontrados, carritoId } = wizardState;

  if (['si', 'sí', 's', 'yes'].includes(inputLower)) {
    await userContext.clearWizardState();
    const textoNotas = 'Productos no encontrados:\n' + noEncontrados.map(function(item, i) {
      const desc = item.descripcion || item.clave || 'Sin descripción';
      return (i + 1) + ') ' + desc + (item.cantidad && item.cantidad > 1 ? ' x' + item.cantidad : '');
    }).join('\n');
    const resultado = await actualizarObservaciones(carritoId, textoNotas, 'append');
    if (resultado && resultado.success) {
      return 'Listo, los productos no encontrados fueron agregados como nota en el carrito.';
    }
    return 'No fue posible agregar las notas: ' + (resultado ? resultado.message : 'error desconocido');
  }

  if (['no', 'n'].includes(inputLower)) {
    await userContext.clearWizardState();
    return 'De acuerdo, los productos no encontrados no fueron agregados como nota.';
  }

  // Respuesta inválida — re-preguntar con la lista
  const lista = noEncontrados.map(function(item, i) {
    return (i + 1) + ') ' + (item.descripcion || item.clave || 'Sin descripción');
  }).join('\n');
  return 'Por favor responde *sí* o *no*.\n\nProductos no encontrados:\n' + lista + '\n\n¿Deseas agregarlos como nota al carrito?';
}

async function transcribirAudio(audioUrl, apiKey) {
  try {
    const { toFile } = require('openai/uploads');
    const openaiWhisper = new OpenAI({ apiKey });

    const buffer = await descargarArchivo(audioUrl);
    const ext = (audioUrl.split('?')[0].split('.').pop() || 'ogg').toLowerCase();
    const file = await toFile(buffer, `audio.${ext}`, { type: `audio/${ext}` });

    const transcripcion = await openaiWhisper.audio.transcriptions.create({
      file,
      model: 'whisper-1',
      language: 'es'
    });

    console.log(`🎤 Transcripción Whisper: "${(transcripcion.text || '').substring(0, 100)}"`);
    return transcripcion.text || null;
  } catch (error) {
    console.error('Error transcribiendo audio:', error.message);
    return null;
  }
}

async function appendCarritoFooter(texto, userContext) {
  const carritoActivo = await userContext.getCarrito();
  if (carritoActivo && !texto.includes('Carrito activo:')) {
    const folioActivo = await userContext.getFolio();
    return texto + '\n\nCarrito activo: ' + carritoActivo + (folioActivo ? ' | Folio: ' + folioActivo : '');
  }
  return texto;
}

async function procesarWizardImagenCarrito(wizardState, messageContent, userContext) {
  const inputLower = (messageContent || '').trim().toLowerCase();
  const { encontrados, noEncontrados } = wizardState;

  if (['si', 'sí', 's', 'yes'].includes(inputLower)) {
    await userContext.clearWizardState();
    const carritoIdActual = await userContext.getCarrito();
    const resultadoCarrito = await agregarEncontradosAlCarrito(encontrados, carritoIdActual);
    if (resultadoCarrito && resultadoCarrito.success) {
      const nuevoCarritoId = resultadoCarrito.carritoId || carritoIdActual;
      if (!carritoIdActual) {
        await userContext.setCarrito(nuevoCarritoId, resultadoCarrito.folio || null);
      }
      if (noEncontrados && noEncontrados.length > 0) {
        await userContext.setWizardState({ tipo: 'imagen_notas', noEncontrados, carritoId: nuevoCarritoId });
        return 'Los productos encontrados fueron agregados al carrito.\n\n¿Deseas agregar los productos no encontrados como nota al carrito? (sí/no)';
      }
      return 'Productos agregados al carrito correctamente.';
    }
    return 'No fue posible agregar los productos al carrito: ' + (resultadoCarrito ? resultadoCarrito.message : 'error desconocido');
  }

  if (['no', 'n'].includes(inputLower)) {
    await userContext.clearWizardState();
    return 'De acuerdo, los productos no fueron agregados al carrito.';
  }

  return 'Por favor responde *sí* o *no*.\n\n¿Deseas agregar estos productos al carrito?';
}

async function procesarWizardProspecto(wizardState, messageContent, userContext, url_crm_zeus, api_access_token) {
  const paso = wizardState.paso;
  const datos = wizardState.datos;
  const input = (messageContent || '').trim();
  const inputLower = input.toLowerCase();

  if (inputLower === '/salir') {
    await userContext.clearWizardState();
    return 'Registro de prospecto cancelado.';
  }

  switch (paso) {
    case 1: {
      if (!validarNombre(input)) {
        return 'Por favor ingresa un nombre de organización válido (mínimo 3 caracteres).';
      }
      datos.nombre_prospecto = input;
      await userContext.setWizardState({ tipo: 'prospecto', paso: 2, datos });
      return '¿Cuál es el nombre del contacto?';
    }
    case 2: {
      if (!validarNombre(input)) {
        return 'Por favor ingresa un nombre de contacto válido (mínimo 3 caracteres).';
      }
      datos.nombre_contacto = input;
      await userContext.setWizardState({ tipo: 'prospecto', paso: 3, datos });
      return '¿Cuál es el número de celular del contacto?';
    }
    case 3: {
      if (!validarTelefono(input)) {
        return 'Por favor ingresa un número de celular válido (mínimo 10 dígitos).';
      }
      datos.celular = input.replace(/\D/g, '');
      await userContext.setWizardState({ tipo: 'prospecto', paso: 4, datos });
      return '¿Deseas agregar un número de teléfono de oficina? (sí/no)';
    }
    case 4: {
      if (['si', 'sí', 's', 'yes'].includes(inputLower)) {
        await userContext.setWizardState({ tipo: 'prospecto', paso: 5, datos });
        return '¿Cuál es el número de teléfono de oficina?';
      }
      if (['no', 'n'].includes(inputLower)) {
        datos.telefono_oficina = null;
        await userContext.setWizardState({ tipo: 'prospecto', paso: 6, datos });
        return formatearResumenProspecto(datos);
      }
      return 'Por favor responde *sí* o *no*. ¿Deseas agregar un número de teléfono de oficina?';
    }
    case 5: {
      if (!validarTelefono(input)) {
        return 'Por favor ingresa un número de teléfono de oficina válido (mínimo 10 dígitos).';
      }
      datos.telefono_oficina = input.replace(/\D/g, '');
      await userContext.setWizardState({ tipo: 'prospecto', paso: 6, datos });
      return formatearResumenProspecto(datos);
    }
    case 6: {
      if (['si', 'sí', 's', 'yes'].includes(inputLower)) {
        await userContext.clearWizardState();
        const resultado = await crearProspecto(url_crm_zeus, api_access_token, datos);
        if (resultado && resultado.success) {
          return 'Prospecto registrado exitosamente.';
        }
        return resultado ? resultado.message : 'Error desconocido al registrar el prospecto.';
      }
      if (['no', 'n'].includes(inputLower)) {
        await userContext.clearWizardState();
        return 'Registro cancelado. Los datos no fueron guardados.';
      }
      return formatearResumenProspecto(datos);
    }
    default:
      await userContext.clearWizardState();
      return 'Ocurrió un error en el flujo. Por favor intenta de nuevo con /+prospecto.';
  }
}

// ============================================================
// HANDLER CORREGIDO - procesarMensajeWebhook()
// Tool-Calling Loop Real - DAIKO V23.3.0
// ============================================================

async function procesarMensajeWebhook(webhookData) {
  // Envuelve toda la request en su propio contexto aislado de crm.js
  // (cliente_id, moneda_id, api_access_token, url_crm_zeus, etc.) para que
  // requests concurrentes de distintos usuarios/cuentas no se mezclen entre sí.
  return runWithCrmContext(async () => {
  let openai; // local a esta request (antes era variable de módulo compartida)
  try {
    let sender = webhookData.conversation.meta.sender;

    const extractedData = extraerDatosWebhook(webhookData);
    if (!extractedData.success) {
      return extractedData;
    }

    let { conversationId, messageContent, senderId, senderName, messageType, inboxId, attachments } = extractedData.data;

    const imagenAdjunta = attachments.find(esImagenAdjunta) || null;
    const excelAdjunto = attachments.find(esExcelAdjunto) || null;
    const audioAdjunto = attachments.find(esAudioAdjunto) || null;

    // ============================================================
    // COMANDOS DE CONTROL DE AGENTE (mensajes salientes - no aparecen en /ver_comandos)
    // ============================================================
    // Un agente humano los escribe como respuesta normal (outgoing) en Chatwoot
    // para pausar/reanudar el procesamiento automático de Daiko en esta conversación.
    if (messageType === 'outgoing') {
      const msgNormOutgoing = messageContent ? messageContent.trim().toLowerCase() : '';
      const userIdOutgoing = `chatwoot_${conversationId}`;
      const userContextOutgoing = new UserContext(userIdOutgoing);

      if (msgNormOutgoing === '=pausar_agente') {
        await userContextOutgoing.setPausado(true);
        console.log('⏸️ Comando de control:', msgNormOutgoing, userIdOutgoing);
        return {
          success: true,
          data: {
            conversationId, response: 'Agente pausado para este usuario.', fileName: '',
            userId: userIdOutgoing, senderName, originalMessage: messageContent, private: true
          },
          message: 'Comando de control de agente procesado'
        };
      }
      if (msgNormOutgoing === '=activar_agente') {
        await userContextOutgoing.setPausado(false);
        console.log('▶️ Comando de control:', msgNormOutgoing, userIdOutgoing);
        return {
          success: true,
          data: {
            conversationId, response: 'Agente reactivado para este usuario.', fileName: '',
            userId: userIdOutgoing, senderName, originalMessage: messageContent, private: true
          },
          message: 'Comando de control de agente procesado'
        };
      }

      return {
        success: false,
        message: "Mensaje no procesable - solo se procesan mensajes entrantes con contenido"
      };
    }

    if (messageType !== 'incoming' || (!messageContent && !imagenAdjunta && !excelAdjunto && !audioAdjunto)) {
      return {
        success: false,
        message: "Mensaje no procesable - solo se procesan mensajes entrantes con contenido"
      };
    }

    // Preparar contexto del usuario (independiente de APIs externas)
    const userId = `chatwoot_${conversationId}`;
    const userContext = new UserContext(userId);

    // Si un agente pausó a Daiko para este usuario (=pausar_agente), no procesar
    // ni contestar mensajes entrantes hasta que se envíe =activar_agente.
    if (await userContext.getPausado()) {
      console.log(`⏸️ Agente pausado para ${userId} - mensaje entrante ignorado`);
      return {
        success: false,
        message: "Agente pausado para este usuario - mensaje entrante ignorado"
      };
    }

    // Activar indicador "escribiendo..." inmediatamente
    toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'on', webhookData.instance_url);

    const _t0 = Date.now();
    let _tStep = Date.now();
    console.log(`⏱️ [0] Inicio procesamiento`);

    // ✅ Filtro "solo con existencia": inyectar al contexto de CRM (AsyncLocalStorage)
    // para que buscarProductos lo aplique en cualquier búsqueda de este request,
    // sin tener que threadearlo por cada call-site.
    setFiltroExistenciaContext(await userContext.getFiltroExistencia());

    // ============================================================
    // COMANDOS DE SISTEMA (prioridad absoluta - antes de cualquier API)
    // ============================================================
    const msgNormEarly = messageContent ? messageContent.trim().toLowerCase() : '';
    let respuestaComandoSistema = null;

    if (/^(reinici(ar|ate|a)|reset|borrar\s*conversaci[oó]n|empezar\s*de\s*nuevo)\s*[!.?]*$/i.test(msgNormEarly)) {
      await userContext.reset();
      respuestaComandoSistema = 'Claro, a partir de este momento inicia una conversación nueva';
    } else if (msgNormEarly === '/cotizar') {
      const comandoActivo = await userContext.getComandoActivo();
      if (comandoActivo) {
        respuestaComandoSistema = comandoActivo.mensaje;
      } else {
        await userContext.setModoVendedor(true);
        respuestaComandoSistema = 'Modo cotizar activado. ¿Con qué cliente deseas trabajar?';
      }
    } else if (msgNormEarly === '/refacciones') {
      const comandoActivo = await userContext.getComandoActivo();
      if (comandoActivo) {
        respuestaComandoSistema = comandoActivo.mensaje;
      } else {
        await userContext.setModoRefacciones(true);
        respuestaComandoSistema = 'Listo, entramos en modo refacciones. Ahora dime qué pieza, servicio o vehículo quieres cotizar.';
      }
    } else if (msgNormEarly === '/salir_refacciones') {
      await userContext.setModoRefacciones(false);
      respuestaComandoSistema = 'Listo, salimos del modo refacciones. Ahora continuaré con la búsqueda general.';
    } else if (msgNormEarly === '/salir') {
      await Promise.all([
        userContext.clearModoVendedor(),
        userContext.clearWizardState(),
        userContext.setModoRefacciones(false)
      ]);
      respuestaComandoSistema = 'Modo desactivado.';
    } else if (msgNormEarly === '=ver_productos_con_existencia') {
      await userContext.setFiltroExistencia(true);
      respuestaComandoSistema = 'Listo, a partir de ahora solo te mostraré productos con existencia disponible.';
    } else if (msgNormEarly === '=ver_productos_todos') {
      await userContext.setFiltroExistencia(false);
      respuestaComandoSistema = 'Listo, ahora te mostraré todos los productos, tengan o no existencia.';
    } else if (msgNormEarly === '/ver_comandos') {
      respuestaComandoSistema =
        'Flujos:\n' +
        '   reiniciar — Borra la sesión y empieza una conversación nueva.\n' +
        '   /cotizar — Activa el modo vendedor para cotizar a nombre de un cliente.\n' +
        '   /+prospecto — Registra un nuevo prospecto en el CRM.\n' +
        '   /refacciones — Activa el modo refacciones (autopartes, servicios y vehículos).\n' +
        '   /salir_refacciones — Sale del modo refacciones.\n' +
        '   /salir — Desactiva el modo vendedor o cualquier flujo activo.\n\n' +
        'Consultas rápidas:\n' +
        '   ?saldo — Consulta el saldo pendiente del cliente.\n' +
        '   ?existencia <id> — Consulta la existencia de un artículo por su ID.\n' +
        '   ?estatuspedido <folio> — Consulta el estado de un pedido por folio.\n\n' +
        'Otros comandos:\n' +
        '   =<clave> — Busca un artículo por clave exacta. Ej: =ABC123\n' +
        '   =ver_productos_con_existencia — Muestra solo productos con existencia disponible.\n' +
        '   =ver_productos_todos — Vuelve a mostrar todos los productos (con o sin existencia).';
    } else {
      // "cotizar", "hola, quiero cotizar?": instrucciones para quien no sabe cómo usar el bot,
      // de la respuesta predefinida sobre cotizar si la cuenta tiene una (texto literal, sin GPT)
      respuestaComandoSistema = await instruccionesSiPideCotizar(
        messageContent,
        (query) => buscarPredefinidas(webhookData.token, webhookData.account_id, query, { limit: 3, threshold: 0.4, compose: false }, webhookData.instance_url),
        limpiarContenidoPredefinida
      );
    }

    if (respuestaComandoSistema !== null) {
      console.log('⚡ Comando de sistema detectado:', msgNormEarly);
      return {
        success: true,
        data: { conversationId, response: respuestaComandoSistema, fileName: '', userId, senderName, originalMessage: messageContent },
        message: 'Mensaje procesado correctamente'
      };
    }

    // ============================================================
    // FASE 1: Llamadas independientes en PARALELO
    // getOPENAI_APIKEY, getHooksCrm, keepAlive (todos independientes)
    // ============================================================
    _tStep = Date.now();
    const [OPENAI_APIKEY, hooks] = await Promise.all([
      getOPENAI_APIKEY(webhookData.token, webhookData.account_id, webhookData.instance_url),
      webhookData._hooks || getHooksCrm(webhookData.token, webhookData.account_id, webhookData.instance_url),
      userContext.keepAlive()
    ]);
    console.log(`⏱️ [1] FASE 1 (getOPENAI_APIKEY + getHooksCrm + keepAlive): ${Date.now() - _tStep}ms`);

    // Inicializar OpenAI
    openai = new OpenAI({
      apiKey: OPENAI_APIKEY[0].settings.api_key
    });

    // Transcribir audio si es un mensaje de voz
    if (audioAdjunto && !messageContent) {
      const audioUrl = audioAdjunto.data_url || audioAdjunto.file_url;
      if (audioUrl) {
        console.log(`\n🎤 Audio detectado, transcribiendo...`);
        const transcripcion = await transcribirAudio(audioUrl, OPENAI_APIKEY[0].settings.api_key);
        if (transcripcion) {
          messageContent = transcripcion;
        } else {
          return {
            success: true,
            data: { conversationId, response: 'No pude procesar el mensaje de voz. ¿Puedes escribir tu mensaje?', fileName: '', userId: `chatwoot_${conversationId}`, senderName, originalMessage: '' },
            message: 'Mensaje procesado correctamente'
          };
        }
      }
    }

    const item = hooks.length >= 1 ? hooks.find((element) => element.inbox.id === inboxId) : null;

    if (!inboxId || !item) {
      return {
        success: false,
        message: "Mensaje no procesable - no hay hooks que concuerden con el inbox_id"
      };
    }

    const url_crm_zeus = item.settings.api_url_base+'/';
    const api_access_token = item.settings.api_access_token;
    const contact_id = item.settings.contact_id;
    const almacen_id = item.settings.almacen_id;

    // ============================================================
    // FASE 2: buscarcliente2 + toSystemContext en PARALELO
    // (ambos necesitan hooks/userContext pero son independientes entre si)
    // ============================================================
    _tStep = Date.now();
    const [Cliente, contextStr] = await Promise.all([
      buscarcliente2(url_crm_zeus, api_access_token, {
        email: sender.email,
        phone_number: sender.phone_number,
        contact_id: contact_id,
        almacen_id: almacen_id,
        senderName,
        userContext
      }),
      userContext.toSystemContext()
    ]);
    console.log(`⏱️ [2] FASE 2 (buscarcliente2 + toSystemContext): ${Date.now() - _tStep}ms`);

    if (Cliente && !Cliente.success) {
      console.error('❌ buscarcliente2 falló, abortando procesamiento:', Cliente.message);
      const errorMsg = Cliente.message || 'No fue posible identificar al cliente. Por favor intenta más tarde.';
      return {
        success: true,
        data: { conversationId, response: errorMsg, fileName: '', userId, senderName, originalMessage: messageContent },
        message: 'Mensaje procesado correctamente'
      };
    }

    if (Cliente && Cliente.data && Cliente.data.NOMBRE_COMERCIAL) {
      await userContext.setNombre(Cliente.data.NOMBRE_COMERCIAL);
    }
    if (senderName) {
      await userContext.setNombreContacto(senderName);
    }

    const systemPromptWithContext = systemPrompt;

    if (!conversations.has(userId)) {
      conversations.set(userId, []);
    }

    // ============================================================
    // WIZARD /+prospecto (después de FASE 2 para tener credenciales CRM)
    // ============================================================
    const wizardState = await userContext.getWizardState();

    if (wizardState && wizardState.tipo === 'imagen_carrito') {
      let respuestaWizard = await procesarWizardImagenCarrito(wizardState, messageContent, userContext);
      respuestaWizard = await appendCarritoFooter(respuestaWizard, userContext);
      toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
      return {
        success: true,
        data: { conversationId, response: respuestaWizard, fileName: '', userId, senderName, originalMessage: messageContent },
        message: 'Mensaje procesado correctamente'
      };
    }

    if (wizardState && wizardState.tipo === 'imagen_notas') {
      let respuestaWizard = await procesarWizardImagenNotas(wizardState, messageContent, userContext);
      respuestaWizard = await appendCarritoFooter(respuestaWizard, userContext);
      toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
      return {
        success: true,
        data: { conversationId, response: respuestaWizard, fileName: '', userId, senderName, originalMessage: messageContent },
        message: 'Mensaje procesado correctamente'
      };
    }

    if (wizardState && wizardState.tipo === 'prospecto') {
      const respuestaWizard = await procesarWizardProspecto(wizardState, messageContent, userContext, url_crm_zeus, api_access_token);
      toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
      return {
        success: true,
        data: { conversationId, response: respuestaWizard, fileName: '', userId, senderName, originalMessage: messageContent },
        message: 'Mensaje procesado correctamente'
      };
    }

    if (msgNormEarly === '/+prospecto') {
      const comandoActivo = await userContext.getComandoActivo();
      if (comandoActivo) {
        toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
        return {
          success: true,
          data: { conversationId, response: comandoActivo.mensaje, fileName: '', userId, senderName, originalMessage: messageContent },
          message: 'Mensaje procesado correctamente'
        };
      }
      await userContext.setWizardState({ tipo: 'prospecto', paso: 1, datos: {} });
      toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
      return {
        success: true,
        data: { conversationId, response: '¿Cuál es el nombre de la organización?', fileName: '', userId, senderName, originalMessage: messageContent },
        message: 'Mensaje procesado correctamente'
      };
    }

    // ============================================================
    // MODO VENDEDOR: pasar la cotización a otro cliente ("cambia la cotización a López")
    // Lo maneja el código con el estado en Redis: GPT no elige a qué cliente se pasa.
    // cliente_vendedor sólo existe en modo vendedor con un cliente ya elegido.
    // ============================================================
    const clienteVendedorActual = await userContext.getClienteVendedor();
    const esComandoCambio = /^[\/=?@]/.test((messageContent || '').trim());

    if (clienteVendedorActual && clienteVendedorActual.CLIENTE_ID && messageContent && !esComandoCambio && !imagenAdjunta && !excelAdjunto) {
      const contextoCambio = {
        carritoId: await userContext.getCarrito(),
        folio: await userContext.getFolio(),
        clienteActual: clienteVendedorActual
      };
      const depsCambio = {
        buscarClientes: buscarClientesPorNombre,
        buscarClientePorId: async (id) => {
          const cliente = await buscarClientePorIdLocal(id);
          return { success: true, data: cliente ? [cliente] : [] };
        },
        cambiarCliente: cambiarClienteCarrito,
        quitarArticulo: (carritoId, articuloId, unidades) => agregarAlCarrito(articuloId, unidades, carritoId, 'remove'),
        verCarrito,
        formatearCarrito: formatearCarritoTexto,
        guardarCliente: (cliente) => userContext.setClienteVendedor(cliente),
        // "Cambiar de cliente" sin pasar la cotización: el carrito activo es del cliente anterior
        soltarCarrito: () => userContext.setCarrito('', '')
      };

      let resultadoCambio = null;
      try {
        const estadoCambio = await userContext.getCambioCliente();
        if (estadoCambio) resultadoCambio = await continuarCambio(estadoCambio, messageContent, contextoCambio, depsCambio);
        if (!resultadoCambio) {
          if (estadoCambio) {
            console.log(`👥 "${messageContent}" no es respuesta para el cambio de cliente (paso ${estadoCambio.paso}): se cancela y sigue el flujo normal`);
            await userContext.clearCambioCliente();
          }
          const pedidoCambio = pidioCambio(messageContent);
          if (pedidoCambio) {
            console.log(`👥 Cambio de cliente pedido (${pedidoCambio.nombre || 'sin nombre'}), carrito ${contextoCambio.carritoId || 'ninguno'}`);
            resultadoCambio = await iniciarCambio(pedidoCambio, contextoCambio, depsCambio);
          }
        }
      } catch (errorCambio) {
        // El mensaje sí era para este flujo: mandarlo a GPT haría que contestara un "sí" suelto
        console.error('❌ Error en el cambio de cliente:', errorCambio.message);
        await userContext.clearCambioCliente().catch(() => {});
        resultadoCambio = { texto: 'Tuve un problema al cambiar el cliente. Intenta de nuevo en unos minutos.', estado: null };
      }

      if (resultadoCambio) {
        console.log(`👥 Cambio de cliente: "${messageContent}" → ${resultadoCambio.estado ? 'paso ' + resultadoCambio.estado.paso : 'terminado'}\n${resultadoCambio.texto}`);
        if (resultadoCambio.estado) await userContext.setCambioCliente(resultadoCambio.estado);
        else await userContext.clearCambioCliente();
        const respuestaCambio = await appendCarritoFooter(resultadoCambio.texto, userContext);
        toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
        return {
          success: true,
          data: { conversationId, response: respuestaCambio, fileName: '', userId, senderName, originalMessage: messageContent },
          message: 'Mensaje procesado correctamente'
        };
      }
    }

    // ============================================================
    // BÚSQUEDA GUIADA: respuesta a una pregunta pendiente (marca, presentación...)
    // Va antes del clasificador y de GPT-4o: el código filtra los productos reales
    // guardados en Redis, así GPT no tiene oportunidad de inventar IDs ni precios.
    // Si la respuesta no es para la guía, se cancela y sigue el flujo normal.
    // ============================================================
    const busquedaGuiada = await userContext.getBusquedaGuiada();

    if (busquedaGuiada) {
      const esComando = /^[\/=?@]/.test((messageContent || '').trim());
      let resultadoGuia = null;

      if (messageContent && !esComando && !imagenAdjunta && !excelAdjunto) {
        try {
          resultadoGuia = await procesarRespuesta(busquedaGuiada, messageContent, openai);
          // No contestó la pregunta pero cambió una respuesta anterior: "mejor para tacos"
          if (!resultadoGuia) resultadoGuia = reabrirGuia(memoriaDeGuia(busquedaGuiada.items), messageContent);
        } catch (errorGuia) {
          console.error('❌ Error en búsqueda guiada, sigue el flujo normal:', errorGuia.message);
        }
      }

      if (resultadoGuia) {
        await guardarResultadoGuia(resultadoGuia, userContext);
        const respuestaGuia = await appendCarritoFooter(resultadoGuia.texto, userContext);
        toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
        return {
          success: true,
          data: { conversationId, response: respuestaGuia, fileName: '', userId, senderName, originalMessage: messageContent },
          message: 'Mensaje procesado correctamente'
        };
      }

      console.log('🧭 La respuesta no es para la búsqueda guiada: se cancela y sigue el flujo normal');
      await userContext.clearBusquedaGuiada();
    } else {
      // Ya se mostró la lista final: "mejor kileado" cambia una respuesta de la guía. Sin
      // esto el mensaje llega a GPT, que puede contestar sin buscar e inventar productos.
      const guiaAnterior = await userContext.getGuiaAnterior();
      const esComando = /^[\/=?@]/.test((messageContent || '').trim());
      let resultadoReabierto = null;
      if (guiaAnterior && messageContent && !esComando && !imagenAdjunta && !excelAdjunto) {
        try {
          resultadoReabierto = reabrirGuia(guiaAnterior, messageContent);
        } catch (errorGuia) {
          console.error('❌ Error reabriendo la búsqueda guiada, sigue el flujo normal:', errorGuia.message);
        }
      }
      if (resultadoReabierto) {
        await guardarResultadoGuia(resultadoReabierto, userContext);
        const respuestaGuia = await appendCarritoFooter(resultadoReabierto.texto, userContext);
        toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
        return {
          success: true,
          data: { conversationId, response: respuestaGuia, fileName: '', userId, senderName, originalMessage: messageContent },
          message: 'Mensaje procesado correctamente'
        };
      }
    }

    // FASE 3: getMessages (necesita contextStr de FASE 2)
    _tStep = Date.now();
    const conversationHistory = await getMessages(webhookData.token, webhookData.account_id, webhookData.conversation_id, contextStr, webhookData.instance_url);
    console.log(`⏱️ [3] FASE 3 (getMessages): ${Date.now() - _tStep}ms`);

    // Si el mensaje es un audio transcrito, agregarlo al historial
    // (el audio aparece sin contenido en Chatwoot y getMessages lo salta)
    if (audioAdjunto && messageContent) {
      conversationHistory.push({ role: 'user', content: messageContent });
    }

    // ============================================================
    // RESTAURAR CARRITO DESDE HISTORIAL SI REDIS EXPIRÓ
    // ============================================================
    const carritoActual = await userContext.getCarrito();
    if (carritoActual === null) {
      // Solo restaurar desde el mensaje más reciente del asistente.
      // Si el último mensaje no tiene "Carrito activo:" significa que fue
      // intencionalmente limpiado (pedido confirmado, reinicio, etc.) — no restaurar.
      const lastAssistantMsg = [...conversationHistory].reverse().find(m => m.role === 'assistant' && m.content);
      if (lastAssistantMsg) {
        const match = lastAssistantMsg.content.match(/Carrito activo:\s*(\d+)(?:\s*\|\s*Folio:\s*(\S+))?/);
        if (match) {
          console.log('🔄 Restaurando carrito desde historial (último mensaje):', match[1], match[2] || 'sin folio');
          await userContext.setCarrito(match[1], match[2] || null);
          const contextStrActualizado = await userContext.toSystemContext();
          for (let j = 0; j < conversationHistory.length; j++) {
            if (conversationHistory[j].role === 'system') {
              conversationHistory[j].content = contextStrActualizado;
              break;
            }
          }
        }
      }
    }

    // ============================================================
    // COMANDOS DE CONSULTA (prefijo '?') - antes del clasificador
    // Usan cliente_id/celular ya seteados por buscarcliente2
    // ============================================================
    if (messageContent && messageContent.trim().startsWith('?')) {
      const resultadoQuery = await ejecutarQueryComando(messageContent);
      if (resultadoQuery !== null) {
        let respuestaQuery;
        if (!resultadoQuery.success) {
          respuestaQuery = resultadoQuery.error;
        } else {
          const gptFormat = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              {
                role: 'system',
                content: 'Eres un asistente de ventas. Formatea el siguiente resultado de la API de forma natural y concisa para el usuario. Sin markdown ni símbolos especiales.'
              },
              {
                role: 'user',
                content: `Comando: ${resultadoQuery.cmd}\nResultado: ${JSON.stringify(resultadoQuery.data)}`
              }
            ],
            temperature: 0.3,
            max_tokens: 500
          });
          respuestaQuery = gptFormat.choices[0].message.content;
        }
        conversationHistory.push({ role: 'assistant', content: respuestaQuery });
        return {
          success: true,
          data: { conversationId, response: respuestaQuery, fileName: '', userId, senderName, originalMessage: messageContent },
          message: 'Mensaje procesado correctamente'
        };
      }
    }

    // ============================================================
    // EXCEL / CSV CON LISTA DE COMPRAS - antes del clasificador
    // ============================================================
    if (excelAdjunto) {
      console.log('📊 Excel adjunto detectado, procesando lista de compras...');
      try {
        const fileUrl = excelAdjunto.data_url || excelAdjunto.file_url;
        const items = await extraerListaDeExcel(fileUrl);

        if (!items || items.length === 0) {
          const respuestaExcel = 'No pude identificar productos en el archivo. Verifica que tenga columnas con encabezados: clave, nombre y/o cantidad.';
          conversationHistory.push({ role: 'assistant', content: respuestaExcel });
          return {
            success: true,
            data: { conversationId, response: respuestaExcel, fileName: '', userId, senderName, originalMessage: messageContent || '' },
            message: 'Mensaje procesado correctamente'
          };
        }

        console.log('📋 Items extraídos de Excel:', items.length);
        const { encontrados, noEncontrados } = await buscarItemsLista(items, openai, webhookData.account_id);

        const pideCarrito = mensajePideCarrito(messageContent);
        let resultadoCarrito = null;

        if (pideCarrito && encontrados.length > 0) {
          const carritoIdActual = await userContext.getCarrito();
          resultadoCarrito = await agregarEncontradosAlCarrito(encontrados, carritoIdActual);
          if (resultadoCarrito && resultadoCarrito.success) {
            const nuevoCarritoId = resultadoCarrito.carritoId || carritoIdActual;
            if (!carritoIdActual) {
              await userContext.setCarrito(nuevoCarritoId, resultadoCarrito.folio || null);
            }
            if (noEncontrados.length > 0) {
              await userContext.setWizardState({ tipo: 'imagen_notas', noEncontrados, carritoId: nuevoCarritoId });
            }
          }
        }

        if (!pideCarrito && encontrados.length > 0) {
          await userContext.setWizardState({ tipo: 'imagen_carrito', encontrados, noEncontrados });
        }

        let respuestaExcel = formatearRespuestaImagen(encontrados, noEncontrados, resultadoCarrito, pideCarrito);
        respuestaExcel = await appendCarritoFooter(respuestaExcel, userContext);
        conversationHistory.push({ role: 'assistant', content: respuestaExcel });
        return {
          success: true,
          data: { conversationId, response: respuestaExcel, fileName: '', userId, senderName, originalMessage: messageContent || '' },
          message: 'Mensaje procesado correctamente'
        };
      } catch (errorExcel) {
        console.error('❌ Error procesando Excel:', errorExcel.message);
        const respuestaError = 'Ocurrió un error al procesar el archivo. Por favor intenta de nuevo.';
        return {
          success: true,
          data: { conversationId, response: respuestaError, fileName: '', userId, senderName, originalMessage: messageContent || '' },
          message: 'Mensaje procesado correctamente'
        };
      }
    }

    // ============================================================
    // IMAGEN CON LISTA DE COMPRAS - antes del clasificador
    // ============================================================
    if (imagenAdjunta) {
      console.log('🖼️  Imagen adjunta detectada, procesando lista de compras...');
      try {
        const imageUrl = imagenAdjunta.data_url;
        const items = await extraerListaDeImagen(imageUrl, openai);

        if (!items || items.length === 0) {
          const respuestaOcr = 'No pude identificar productos en la imagen. ¿Podrías enviar una imagen más clara o escribir los productos directamente?';
          conversationHistory.push({ role: 'assistant', content: respuestaOcr });
          return {
            success: true,
            data: { conversationId, response: respuestaOcr, fileName: '', userId, senderName, originalMessage: messageContent || '' },
            message: 'Mensaje procesado correctamente'
          };
        }

        console.log('📋 Items extraídos de imagen:', items.length);
        const { encontrados, noEncontrados } = await buscarItemsLista(items, openai, webhookData.account_id);

        const pideCarrito = mensajePideCarrito(messageContent);
        let resultadoCarrito = null;

        if (pideCarrito && encontrados.length > 0) {
          const carritoIdActual = await userContext.getCarrito();
          resultadoCarrito = await agregarEncontradosAlCarrito(encontrados, carritoIdActual);
          if (resultadoCarrito && resultadoCarrito.success) {
            const nuevoCarritoId = resultadoCarrito.carritoId || carritoIdActual;
            if (!carritoIdActual) {
              await userContext.setCarrito(nuevoCarritoId, resultadoCarrito.folio || null);
            }
            if (noEncontrados.length > 0) {
              await userContext.setWizardState({
                tipo: 'imagen_notas',
                noEncontrados,
                carritoId: nuevoCarritoId
              });
            }
          }
        }

        if (!pideCarrito && encontrados.length > 0) {
          await userContext.setWizardState({ tipo: 'imagen_carrito', encontrados, noEncontrados });
        }

        let respuestaImagen = formatearRespuestaImagen(encontrados, noEncontrados, resultadoCarrito, pideCarrito);
        respuestaImagen = await appendCarritoFooter(respuestaImagen, userContext);
        conversationHistory.push({ role: 'assistant', content: respuestaImagen });
        return {
          success: true,
          data: { conversationId, response: respuestaImagen, fileName: '', userId, senderName, originalMessage: messageContent || '' },
          message: 'Mensaje procesado correctamente'
        };
      } catch (errorImagen) {
        console.error('❌ Error procesando imagen:', errorImagen.message);
        const respuestaError = 'Ocurrió un error al procesar la imagen. Por favor intenta de nuevo.';
        return {
          success: true,
          data: { conversationId, response: respuestaError, fileName: '', userId, senderName, originalMessage: messageContent || '' },
          message: 'Mensaje procesado correctamente'
        };
      }
    }

    // ============================================================
    // V25.0 - FASE 1: CLASIFICACIÓN DE INTENCIÓN
    // ============================================================

    let promptAUsar = systemPromptWithContext;
    let toolsAUsar = functionDefinitions;
    let clasificacion = null;
    let usarFallback = true;
    let forzarBusqueda = false;  // El clasificador dijo carrito, pero el cliente sólo nombró productos

    // ============================================================
    // MODO_REFACCIONES - prioridad sobre el clasificador V25.0
    // Mientras la sesión esté activa, no se mezcla con MOTOR_GENERAL
    // ============================================================
    const modoRefaccionesActivo = await userContext.getModoRefacciones();

    if (modoRefaccionesActivo) {
      console.log('🔧 MODO_REFACCIONES activo - usando prompt especializado');
      promptAUsar = buildRefaccionesPrompt();
      toolsAUsar = [...functionDefinitions, TOOL_BUSCAR_NUMERO_PARTE_EXTERNO];
      usarFallback = false;
    } else if (USAR_MULTI_PROMPT) {
      console.log('\n' + '='.repeat(60));
      console.log('🎯 V25.0 - SISTEMA MULTI-PROMPT ACTIVO');
      console.log('='.repeat(60));

      try {
        // Preparar contexto para el clasificador (1 hgetall en vez de 5 hget)
        const contextoClasificador = {
          ...await userContext.getClasificadorContext(),
          historial: conversationHistory.slice(-4) // Últimos 4 mensajes
        };

        // PASO 0: Pre-clasificación rápida por keywords (sin API call)
        clasificacion = preClasificarPorKeywords(messageContent, contextoClasificador);

        if (clasificacion) {
          console.log('⚡ FAST PATH: Pre-clasificación por keywords:', clasificacion.accion);
        } else {
          // PASO 1: Clasificar intención con gpt-4o-mini (solo si no hubo match por keywords)
          clasificacion = await clasificarIntencion(
            messageContent,
            contextoClasificador,
            OPENAI_APIKEY[0].settings.api_key
          );
        }

        console.log('📊 Clasificación:', {
          accion: clasificacion.accion,
          sub_accion: clasificacion.sub_accion,
          confianza: clasificacion.confianza,
          parametros: clasificacion.parametros
        });

        if (debeTratarseComoBusqueda(clasificacion, messageContent, mensajePideCarrito(messageContent))) {
          console.log(`🧭 ${clasificacion.accion} → BUSQUEDA_PRODUCTO: el cliente solo nombró productos, sin pedir agregar`);
          clasificacion.accion = 'BUSQUEDA_PRODUCTO';
          clasificacion.sub_accion = 'buscar_nuevo';
          forzarBusqueda = true;
        }

        // Con carrito activo, "agregar" es CARRITO_MODIFICAR: la ruta CARRITO_CREAR no trae
        // agregar_al_carrito y GPT terminaba diciendo "Agregué..." sin llamar ninguna tool.
        // Se respeta "en otro carrito" (nuevo_carrito_con_productos).
        if (clasificacion.accion === 'CARRITO_CREAR'
            && contextoClasificador.carritoId
            && clasificacion.sub_accion !== 'nuevo_carrito_con_productos') {
          console.log(`🧭 CARRITO_CREAR → CARRITO_MODIFICAR: ya hay carrito activo (${contextoClasificador.carritoId})`);
          clasificacion.accion = 'CARRITO_MODIFICAR';
        }

        // PASO 1.5: Resolver referencias ("el primero", "el segundo")
        if (clasificacion.parametros && contextoClasificador.ultimaBusqueda) {
          const ultimosResultados = await userContext.getUltimosResultados
            ? await userContext.getUltimosResultados()
            : [];

          if (ultimosResultados && ultimosResultados.length > 0) {
            clasificacion.parametros = resolverParametrosClasificador(
              clasificacion.parametros,
              ultimosResultados
            );
            console.log('🔗 Referencias resueltas:', clasificacion.parametros);
          }
        }

        // PASO 2: Enrutar a prompt y tools especializados
        const ruteo = enrutarSolicitud(clasificacion, {
          ...contextoClasificador,
          nombre: await userContext.getNombre(),
          clienteVendedor: await userContext.getClienteVendedor()
        });

        if (!ruteo.usarFallback && ruteo.prompt) {
          promptAUsar = ruteo.prompt;
          // BUSQUEDA_TOOLS incluye las de carrito: al forzar la búsqueda se quitan para
          // que GPT no agregue directo con los IDs que ve en el historial
          toolsAUsar = filtrarTools(forzarBusqueda ? ['buscar_productos'] : ruteo.tools, functionDefinitions);
          usarFallback = false;

          // Guardar ultima_accion cuando se clasifica como ORDEN (antes de que GPT pida confirmación)
          if (clasificacion.accion === 'ORDEN') {
            await userContext.setUltimaAccion('ORDEN');
          }

          console.log('✅ Usando prompt especializado:', ruteo.config.descripcion);
          console.log('🛠️ Tools filtradas:', ruteo.tools ? ruteo.tools.length : 'todas');
        } else {
          console.log('⚠️ Usando fallback (prompt completo)');
        }

      } catch (clasificacionError) {
        console.error('❌ Error en clasificación:', clasificacionError.message);
        console.log('⚠️ Fallback: usando prompt completo');
        // En caso de error, usar el flujo original
        promptAUsar = systemPromptWithContext;
        toolsAUsar = functionDefinitions;
      }
    } else {
      console.log('ℹ️ Multi-prompt desactivado (USAR_MULTI_PROMPT=false)');
    }
    console.log(`⏱️ [4] Clasificador: ${Date.now() - _tStep}ms`);

    // ============================================================
    // @buscar_predefinidas (Chatwoot) - después del clasificador
    // Whitelist explícita: solo dispara cuando el clasificador identifica
    // INFO_NEGOCIO, SOLICITAR_ASESOR o CONVERSACION. Las tres comparten
    // tools:[] en el router (ver ACCION_CONFIG) — no tienen acceso a
    // buscar_productos ni a ninguna tool operativa, así que no compiten con
    // el flujo real de ventas. Deliberadamente EXCLUYE DESCONOCIDO: esa es
    // justo la acción que usa el fallback con todas las tools (incluye
    // buscar_productos) — un mensaje de compra real que el clasificador no
    // lograba tipificar quedaba secuestrado por un match semántico de
    // Chatwoot (threshold laxo) antes de llegar al fallback que sí podía
    // buscar en catálogo. Nunca debe dispararse para acciones operativas
    // (BUSQUEDA_PRODUCTO, CARRITO_*, ORDEN, CONSULTA_EXISTENCIA, etc.) para
    // que predefinidas no compita con el flujo real de ventas del bot. Un
    // solo intento por mensaje, sin retry ni loop (el endpoint no tiene
    // rate-limit del lado de Chatwoot).
    // ============================================================
    const accionAdmitePredefinidas = clasificacion &&
      (clasificacion.accion === 'INFO_NEGOCIO' || clasificacion.accion === 'SOLICITAR_ASESOR' || clasificacion.accion === 'CONVERSACION');

    if (accionAdmitePredefinidas && messageContent && messageContent.trim()) {
      console.log(`🔎 Consultando @buscar_predefinidas (${clasificacion.accion}): "${messageContent}"`);
      try {
        const resultadoPredefinidas = await buscarPredefinidas(
          webhookData.token,
          webhookData.account_id,
          messageContent,
          // limit:1 — la cuenta suele tener pocas respuestas predefinidas y el
          // default de Chatwoot (similarity_threshold 0.20, max_results 3) es tan
          // laxo que casi cualquier pregunta recupera varias a la vez; el paso de
          // composición del lado de Chatwoot las mezcla en una sola respuesta
          // aunque sean de temas distintos (ver DirectiveRunner#run_canned_response).
          // Forzamos solo la mejor coincidencia para que la respuesta compuesta
          // corresponda a una sola respuesta predefinida.
          //
          // threshold/compose — con compose:true, Chatwoot (gpt-4o-mini)
          // redacta libremente y a veces inventa datos que no están en el
          // canned response encontrado (ej. horarios/días inventados). Con
          // compose:false, el campo reply siempre viene null - Chatwoot no
          // arma texto sin compose. La solución: compose permanentemente
          // desactivado, y la respuesta se arma aquí mismo con el content
          // LITERAL del mejor match (texto escrito por el negocio, nunca
          // generado) - cero riesgo de invención, a costa de no poder
          // personalizar la redacción.
          // threshold:0.4 calibrado con datos reales de esta cuenta: el
          // mejor match genuino ("HORARIO DE OFICINA" para "cuál es tu
          // horario") dio similarity 0.4427; el falso positivo que causó el
          // bug original ("SALUDOS DE CORTESIA" para "trabajas los
          // domingos") dio 0.33; coincidencias claramente irrelevantes
          // dieron 0.26-0.29. 0.4 separa el falso positivo conocido de la
          // única coincidencia real que hemos medido - si en el futuro se
          // detectan más falsos positivos o negativos, recalibrar con el
          // log de abajo.
          { limit: 3, threshold: 0.4, compose: false },
          webhookData.instance_url
        );

        console.log('📋 Resultado @buscar_predefinidas:', JSON.stringify(resultadoPredefinidas));

        // Filtrar respuestas de puro saludo ("SALUDOS DE CORTESIA"): si el
        // clasificador ya determinó que este mensaje es INFO_NEGOCIO o
        // SOLICITAR_ASESOR (no un saludo — eso se resuelve aparte, sin
        // tocar @buscar_predefinidas), un canned response de saludo NUNCA
        // puede ser la respuesta correcta aquí, sin importar su similarity.
        // Necesario porque, para esta cuenta, "SALUDOS DE CORTESIA" empata
        // en similarity (diferencia <0.01) contra "HORARIO DE OFICINA" para
        // preguntas de horario - cuál gana el top-1 es ruido de embeddings,
        // no señal real.
        const itemsUtiles = (resultadoPredefinidas.items || []).filter(item => {
          const titulo = ((item.title || '') + ' ' + (item.metadata?.short_code || '')).toUpperCase();
          return !titulo.includes('SALUDO');
        });

        // No se usa resultadoPredefinidas.reply (viene null con
        // compose:false) ni se vuelve a activar compose: el texto literal
        // del content del mejor match es la ÚNICA fuente de datos, y se le
        // pide a un LLM propio (prompt acotado, ver
        // redactarRespuestaPredefinida) que solo le dé tono conversacional,
        // sin agregar ningún dato que no esté ya en ese texto.
        if (resultadoPredefinidas.resolved && itemsUtiles[0] && itemsUtiles[0].content) {
          const contenidoLiteral = limpiarContenidoPredefinida(itemsUtiles[0]);
          const respuestaPredefinida = await redactarRespuestaPredefinida(
            openai, contenidoLiteral, messageContent, await userContext.getNombre()
          );
          conversationHistory.push({ role: 'assistant', content: respuestaPredefinida });
          return {
            success: true,
            data: { conversationId, response: respuestaPredefinida, fileName: '', userId, senderName, originalMessage: messageContent },
            message: 'Mensaje procesado correctamente'
          };
        }

        if (resultadoPredefinidas.reason === 'no_directive') {
          // No debería pasar en producción salvo que query llegue vacío tras trim.
          console.warn('⚠️ @buscar_predefinidas devolvió no_directive con query no vacío, revisar integración:', messageContent);
        } else if (resultadoPredefinidas.reason === 'embedding_failed') {
          // Fallo del lado de Chatwoot (OpenAI de la cuenta) - cae al flujo normal, sin reintentar.
          console.warn('⚠️ @buscar_predefinidas: embedding_failed (fallo de OpenAI de la cuenta en Chatwoot), cae a flujo normal de Daiko');
        } else {
          // no_match / llm_empty: no hubo respuesta predefinida aplicable
          console.log(`ℹ️ @buscar_predefinidas sin coincidencia (reason: ${resultadoPredefinidas.reason}), cae a mensaje fijo de "no cuento con esa información"`);
        }
      } catch (errorPredefinidas) {
        // Error de red/HTTP contra Chatwoot: no reintentar, solo loguear y caer al flujo normal de Daiko.
        console.error('❌ Error llamando a @buscar_predefinidas en Chatwoot, cae a flujo normal de Daiko:', errorPredefinidas.message);
      }
    }

    // ============================================================
    // EJECUCIÓN DIRECTA PARA INFO_NEGOCIO / SOLICITAR_ASESOR sin match
    // en @buscar_predefinidas (sin GPT)
    // Antes esto caía al tool-calling loop con buildSaludoPrompt, que es un
    // prompt de "asistente amigable" con una sola regla de texto pidiendo no
    // inventar: GPT-4o no la respeta de forma confiable y termina
    // inventando horarios/políticas/datos del negocio (ver caso real:
    // "trabajas los domingos" → "sí, trabajamos los domingos", inventado).
    // Si el clasificador ya determinó que es INFO_NEGOCIO/SOLICITAR_ASESOR y
    // no hay respuesta predefinida para ello, la única respuesta válida es
    // avisar que no se cuenta con esa información y ofrecer un asesor
    // humano - nunca generar texto libre con el modelo.
    // ============================================================
    if (accionAdmitePredefinidas) {
      console.log(`⚡ Ejecutando ${clasificacion.accion} directamente (sin GPT, sin match en @buscar_predefinidas)`);

      const mensajeSinInfo = clasificacion.accion === 'SOLICITAR_ASESOR'
        ? 'Claro, en un momento te comunico con un asesor para que te atienda directamente.'
        : 'No cuento con esa información en este momento, pero puedo comunicarte con un asesor para que te ayude directamente.';

      conversationHistory.push({ role: 'assistant', content: mensajeSinInfo });

      return {
        success: true,
        data: {
          conversationId,
          response: mensajeSinInfo,
          fileName: '',
          userId,
          senderName,
          originalMessage: messageContent,
          clasificacion: { accion: clasificacion.accion, sub_accion: clasificacion.sub_accion, usarFallback: false }
        },
        message: 'Mensaje procesado correctamente'
      };
    }

    // ============================================================
    // EJECUCIÓN DIRECTA PARA REINICIAR (sin GPT - ahorra tokens)
    // ============================================================
    if (clasificacion && clasificacion.accion === 'REINICIAR') {
      console.log('🔄 Ejecutando REINICIAR directamente (sin GPT)');
      await userContext.reset();

      const mensajeReinicio = 'Claro, a partir de este momento inicia una conversación nueva';

      // Agregar al historial
      conversationHistory.push({
        role: "assistant",
        content: mensajeReinicio
      });

      return {
        success: true,
        data: {
          conversationId,
          response: mensajeReinicio,
          fileName: "",
          userId: userId,
          senderName,
          originalMessage: messageContent,
          clasificacion: {
            accion: 'REINICIAR',
            sub_accion: null,
            usarFallback: false
          }
        },
        message: "Mensaje procesado correctamente"
      };
    }

    // ============================================================
    // EJECUCIÓN DIRECTA PARA SALUDO (sin GPT-4o - ahorra 3-5s)
    // ============================================================
    if (clasificacion && clasificacion.accion === 'SALUDO') {
      console.log('⚡ Ejecutando SALUDO directamente (sin GPT)');

      const hora = new Date().getHours();
      let saludoHora = 'Buen dia';
      if (hora >= 6 && hora < 12) saludoHora = 'Buenos dias';
      else if (hora >= 12 && hora < 19) saludoHora = 'Buenas tardes';
      else saludoHora = 'Buenas noches';

      const nombreCliente = await userContext.getNombre();
      let mensajeSaludo;

      if (clasificacion.sub_accion === 'despedida') {
        mensajeSaludo = nombreCliente
          ? `Hasta pronto, ${nombreCliente}! Fue un placer atenderte.`
          : 'Hasta pronto! Fue un placer atenderte.';
      } else if (messageContent && messageContent.toLowerCase().includes('gracias')) {
        mensajeSaludo = 'Con gusto! Si necesitas algo mas, aqui estare.';
      } else {
        if (senderName && nombreCliente) {
          mensajeSaludo = `${saludoHora} ${senderName}, tu organizacion es ${nombreCliente}! En que puedo ayudarte hoy?`;
        } else if (senderName) {
          mensajeSaludo = `${saludoHora} ${senderName}! En que puedo ayudarte hoy?`;
        } else if (nombreCliente) {
          mensajeSaludo = `${saludoHora}, ${nombreCliente}! En que puedo ayudarte hoy?`;
        } else {
          mensajeSaludo = `${saludoHora}! Soy tu asesor comercial. En que puedo ayudarte?`;
        }
      }

      conversationHistory.push({ role: "assistant", content: mensajeSaludo });

      return {
        success: true,
        data: {
          conversationId,
          response: mensajeSaludo,
          fileName: "",
          userId: userId,
          senderName,
          originalMessage: messageContent,
          clasificacion: { accion: 'SALUDO', sub_accion: clasificacion.sub_accion, usarFallback: false }
        },
        message: "Mensaje procesado correctamente"
      };
    }

    // ============================================================
    // TOOL-CALLING LOOP - IMPLEMENTACIÓN CORRECTA
    // ============================================================

    const MAX_ITERATIONS = 10; // Límite de seguridad
    let iteration = 0;
    let continueLoop = true;
    let isGetPDF = false;
    let pdfData = null;
    let huboBusquedaProductos = false;  // La respuesta lista resultados de búsqueda (no carrito)
    let herramientasEjecutadas = 0;     // Sin ninguna, todo producto que cite GPT salió de su memoria
    let catalogoAcumulado = [];         // Productos de TODAS las búsquedas del turno (para validación)
    const busquedasTurno = [];          // Búsquedas por sustantivo del turno (para la búsqueda guiada)
    let turnoSoloBusquedas = true;      // Si hubo otra tool (carrito, clave...) la respuesta sigue siendo de GPT
    const turnoId = `${userId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; // agrupa búsquedas por categoría del mismo turno

    while (continueLoop && iteration < MAX_ITERATIONS) {
      iteration++;
      console.log(`\n🔄 Tool-calling loop - Iteración ${iteration}/${MAX_ITERATIONS}`);

      // Preparar input con historial actualizado
      // V25.0: Usar prompt especializado si está disponible
      const input = [
        { role: "system", content: promptAUsar },
        ...conversationHistory
      ];
      const tokensEstimados = compactarHistorialTools(input);
      console.log(`📏 [5.${iteration}] Tokens estimados del request: ~${tokensEstimados}`);

      // ✅ LLAMAR AL MODELO CON TOOLS EN CADA ITERACIÓN
      // V25.0: Usar tools filtradas si están disponibles
      _tStep = Date.now();
      const response = await openai.chat.completions.create({
        model: "gpt-4o",  // ✅ MISMO MODELO EN TODAS LAS RONDAS
        messages: input,
        tools: toolsAUsar,  // V25.0: Tools filtradas o todas
        tool_choice: forzarBusqueda && iteration === 1 ? "required" : "auto",
        temperature: 0.3
      });
      console.log(`⏱️ [5.${iteration}] GPT-4o (iteración ${iteration}): ${Date.now() - _tStep}ms`);

      const assistantMessage = response.choices[0].message;
      
      // ============================================================
      // VERIFICAR SI HAY TOOL CALLS
      // ============================================================
      if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
        console.log(`🛠️ Procesando ${assistantMessage.tool_calls.length} tool calls en iteración ${iteration}`);
        
        // Agregar mensaje del asistente al historial
        conversationHistory.push(assistantMessage);

        // ============================================================
        // EJECUTAR CADA TOOL CALL
        // ============================================================
        for (const toolCall of assistantMessage.tool_calls) {
          const { id, function: func } = toolCall;
          const { name, arguments: args } = func;
          
          console.log(`  📌 Ejecutando tool: ${name}`);
          
          try {
            const functionArgs = JSON.parse(args);

            // Última barrera antes de escribir en el carrito: si el cliente nombró un
            // producto y varios coinciden, se le pregunta en vez de dejar que GPT elija.
            // Un error aquí no debe impedir la operación, por eso no se propaga.
            if (!modoRefaccionesActivo) {
              let guiaAgregado = null;
              try {
                const catalogoConocido = (await userContext.getUltimosResultados()).concat(catalogoAcumulado);
                const busquedasAmbiguas = detectarAgregadoAmbiguo(
                  name,
                  functionArgs,
                  messageContent,
                  clasificacion,
                  catalogoConocido
                );
                // Ya es un solo artículo, pero tiene varias presentaciones y no ha elegido
                const faltaPartida = busquedasAmbiguas ? null : detectarFaltaPartida(
                  name,
                  functionArgs,
                  messageContent,
                  catalogoConocido,
                  await userContext.getNotasPartida()
                );
                if (busquedasAmbiguas) {
                  console.warn(`🧭 ${name} bloqueada: el cliente no eligió entre varios productos`, functionArgs);
                  guiaAgregado = iniciarGuia(busquedasAmbiguas, messageContent, { forzar: true });
                  await guardarResultadoGuia(guiaAgregado, userContext);
                } else if (faltaPartida) {
                  console.warn(`🧭 ${name} bloqueada: falta elegir presentación/estado`, functionArgs);
                  guiaAgregado = iniciarGuia(faltaPartida, messageContent, { forzar: true });
                  await guardarResultadoGuia(guiaAgregado, userContext);
                }
              } catch (errorGuia) {
                console.error('❌ Error revisando ambigüedad, sigue la operación:', errorGuia.message);
                guiaAgregado = null;
              }
              if (guiaAgregado) {
                const respuestaGuia = await appendCarritoFooter(guiaAgregado.texto, userContext);
                toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
                return {
                  success: true,
                  data: { conversationId, response: respuestaGuia, fileName: '', userId, senderName, originalMessage: messageContent },
                  message: 'Mensaje procesado correctamente'
                };
              }
            }

            // Las instrucciones especiales de una partida las redacta GPT: sólo pasan si
            // salen de lo que escribió el cliente (este mensaje o los anteriores)
            if (TOOLS_CON_NOTA.includes(name)) {
              const textosCliente = [messageContent].concat(conversationHistory
                .filter(m => m && m.role === 'user' && typeof m.content === 'string')
                .slice(-6)
                .map(m => m.content));
              const limpiarNota = (o) => { if (o && o.observaciones) o.observaciones = instruccionDelCliente(o.observaciones, textosCliente) || null; };
              limpiarNota(functionArgs);
              (Array.isArray(functionArgs.productos) ? functionArgs.productos : []).forEach(limpiarNota);
            }

            // ✅ EJECUTAR TOOL con account_id desde webhookData
            _tStep = Date.now();
            herramientasEjecutadas++;
            const functionResult = await executeFunctionCall(
              name,
              functionArgs,
              userId,
              webhookData.account_id,
              turnoId
            );
            console.log(`⏱️ [6.${iteration}] Tool "${name}": ${Date.now() - _tStep}ms`);
            
            // Manejo especial para generar_pdf: guardar datos del PDF
            if (name === 'generar_pdf' && functionResult.success && functionResult.data) {
              isGetPDF = true;
              pdfData = functionResult.data;
            }

            // La respuesta final listará resultados de búsqueda: habilita descartar
            // IDs que no existan en el catálogo (ver validar_productos_respuesta.js)
            if (name === 'buscar_productos' && functionResult && functionResult.success) {
              huboBusquedaProductos = true;
              // Acumular productos de esta búsqueda para validación al final del turno.
              // Usar catalogo_para_validacion (todos los productos, no solo los 6 visibles)
              // para evitar que el LLM elija de las 100 descripciones y luego sea marcado como "inventado".
              const catalogoFuente = functionResult.catalogo_para_validacion || functionResult.data;
              if (Array.isArray(catalogoFuente)) {
                catalogoAcumulado = catalogoAcumulado.concat(catalogoFuente);
              }
            }

            if (name === 'buscar_productos' && functionArgs.query && !functionArgs.clave && functionResult) {
              registrarBusqueda(busquedasTurno, {
                etiqueta: functionArgs.query,
                sustantivo: functionResult.sustantivo,
                filtros: functionResult.filtros_aplicados || functionArgs.filtros,
                productos: functionResult.catalogo_para_validacion || [],
                total: functionResult.total_disponibles,
                cantidad: cantidadPedida(messageContent, functionResult.sustantivo || functionArgs.query)
              });
            } else {
              turnoSoloBusquedas = false;
            }

            // ✅ AGREGAR RESULTADO AL HISTORIAL
            // catalogo_para_validacion solo lo usa el código (catalogoAcumulado); mandarlo
            // a GPT eran hasta 100 productos completos por iteración (error 429 TPM)
            let resultadoParaGpt = functionResult;
            if (functionResult && typeof functionResult === 'object' && functionResult.catalogo_para_validacion) {
              const { catalogo_para_validacion, ...resto } = functionResult;
              resultadoParaGpt = resto;
            }
            // generar_pdf trae el PDF completo en base64 (data.content): ya se guardó en
            // pdfData para enviarlo como archivo; a GPT solo le sirve saber que se creó
            if (name === 'generar_pdf' && functionResult && functionResult.data && functionResult.data.content) {
              resultadoParaGpt = {
                ...functionResult,
                data: { name: functionResult.data.name, content: '[PDF generado, se envía como archivo adjunto]' }
              };
            }
            conversationHistory.push({
              role: "tool",
              tool_call_id: id,
              content: JSON.stringify(resultadoParaGpt)
            });

            // Solo abortar ante errores JS reales (null/undefined/Error), no ante errores de negocio
            if (!functionResult || functionResult instanceof Error) {
              const errorMsg = functionResult.message || 'Ocurrió un error al procesar la solicitud.';
              console.error(`  ❌ Tool ${name} devolvió error:`, errorMsg);
              conversationHistory.push({ role: 'assistant', content: errorMsg });
              return {
                success: true,
                data: { conversationId, response: errorMsg, fileName: '', userId, senderName, originalMessage: messageContent },
                message: 'Mensaje procesado correctamente'
              };
            }

            // Timeout del CRM o falta de autorización para crear_orden: el texto debe
            // salir TAL CUAL, sin dar otra vuelta al loop de GPT (podría parafrasearlo).
            // Se conserva el aviso de "Carrito activo" al final, igual que en una
            // respuesta final normal, ya que el carrito sigue vigente (preserveCurrentCart).
            if (functionResult.timeout === true || functionResult.requiereAutorizacion === true || functionResult.errorBusqueda === true) {
              let errorMsg = functionResult.message;
              console.error(`  ❌ Tool ${name} devolvió error:`, errorMsg);
              // El detalle técnico sólo lo ve el equipo, en nota privada
              if (functionResult.detalleError) {
                sendMessage(webhookData.token, webhookData.account_id, webhookData.conversation_id, `Error del CRM al buscar productos: ${functionResult.detalleError}`, '', true, webhookData.instance_url)
                  .catch(e => console.error('❌ No se pudo enviar la nota privada:', e.message));
              }
              const carritoActivo = await userContext.getCarrito();
              if (carritoActivo && !errorMsg.includes('Carrito activo:')) {
                const folioActivo = await userContext.getFolio();
                errorMsg += '\n\nCarrito activo: ' + carritoActivo + (folioActivo ? ' | Folio: ' + folioActivo : '');
              }
              conversationHistory.push({ role: 'assistant', content: errorMsg });
              return {
                success: true,
                data: { conversationId, response: errorMsg, fileName: '', userId, senderName, originalMessage: messageContent },
                message: 'Mensaje procesado correctamente'
              };
            }

            console.log(`  ✅ Tool ${name} ejecutada exitosamente`);

          } catch (error) {
            console.error(`  ❌ Error ejecutando ${name}:`, error);
            turnoSoloBusquedas = false;

            conversationHistory.push({
              role: "tool",
              tool_call_id: id,
              content: JSON.stringify({
                success: false,
                message: `Error ejecutando la función: ${error.message}`
              })
            });
          }
        }
        
        // ✅ CONTINUAR LOOP - El modelo puede pedir más tools
        continueLoop = true;
        
      } else {
        // ============================================================
        // NO HAY MÁS TOOL CALLS - GENERAR RESPUESTA FINAL
        // ============================================================
        console.log(`✅ No hay más tool calls. Generando respuesta final.`);
        
        let finalResponse = assistantMessage.content || "";

        // Búsqueda guiada: va al cierre del turno y no tras la primera búsqueda porque
        // GPT puede buscar "agua" y en otra iteración "arroz", que se perdería. Si los
        // catálogos ayudan a acotar, la respuesta se arma con los artículos reales; si
        // no, se queda la de GPT.
        let resultadoGuia = null;
        const admiteGuia = !modoRefaccionesActivo &&
          accionAdmiteGuia(clasificacion, messageContent, mensajePideCarrito(messageContent));

        if (admiteGuia && turnoSoloBusquedas && hayProductos(busquedasTurno)) {
          try {
            resultadoGuia = iniciarGuia(busquedasTurno, messageContent);
            if (resultadoGuia) await guardarResultadoGuia(resultadoGuia, userContext);
          } catch (errorGuia) {
            console.error('❌ Error en búsqueda guiada, se usa la respuesta de GPT:', errorGuia.message);
            resultadoGuia = null;
          }
        }

        if (resultadoGuia) {
          console.log(`🧭 Búsqueda guiada: se reemplaza la respuesta de GPT (${busquedasTurno.length} producto(s))`);
          finalResponse = resultadoGuia.texto;
        } else {
          // ✅ Validar productos citados contra el catálogo real de la búsqueda.
          // El LLM decide qué mostrar; nombre y precio salen de la búsqueda, no de él.
          // Usar catálogo acumulado del turno si hubo múltiples búsquedas; si no, el de Redis
          let catalogoBusqueda = catalogoAcumulado.length > 0
            ? catalogoAcumulado
            : await userContext.getUltimosResultados();

          // GPT contestó sin llamar ninguna herramienta: un ID que no esté en lo ya
          // mostrado ni en el carrito lo inventó (log del 05nov: "mejor kileado" → aires
          // LG y Samsung que no existen). El carrito se consulta sólo en este caso.
          const sinHerramientas = herramientasEjecutadas === 0 && /ID:[ \t]*\d+/.test(finalResponse);
          if (sinHerramientas) {
            const carritoValidar = await userContext.getCarrito();
            const carritoActual = carritoValidar ? await verCarrito(carritoValidar) : null;
            const partidas = carritoActual && carritoActual.success && carritoActual.data && Array.isArray(carritoActual.data.Carrito)
              ? carritoActual.data.Carrito
              : [];
            catalogoBusqueda = catalogoBusqueda.concat(partidas.map(p => ({
              ARTICULO_ID: p.ARTICULO_ID,
              NOMBRE: p.NOMBRE,
              PRECIO: Number(p.UNIDADES) > 0 ? parseFloat((Number(p.PRECIOTOTALARTICULOS) / Number(p.UNIDADES)).toFixed(2)) : p.PRECIO_UNITARIO
            })));
          }

          const validacion = corregirProductosEnRespuesta(finalResponse, catalogoBusqueda, {
            descartarDesconocidos: huboBusquedaProductos || sinHerramientas
          });
          finalResponse = validacion.texto;
          // Si todo lo que listó era inventado, no queda un "¿Cuál te agrego?" sin productos
          if (validacion.stats.bloques > 0 && validacion.stats.descartados === validacion.stats.bloques) {
            finalResponse = 'No encontré esa opción entre los productos disponibles. ¿Quieres que busque otra cosa?';
          }
        }

        // Agregar info del carrito activo al final de la respuesta (si no está ya incluida)
        // No agregar si es respuesta de reinicio
        const esReinicio = finalResponse.includes('conversación nueva') || finalResponse.includes('conversacion nueva');
        if (!esReinicio) {
          const carritoActivo = await userContext.getCarrito();
          if (carritoActivo && !finalResponse.includes('Carrito activo:')) {
            const folioActivo = await userContext.getFolio();
            finalResponse += '\n\nCarrito activo: ' + carritoActivo + (folioActivo ? ' | Folio: ' + folioActivo : '');
          }
        }

        // Agregar respuesta final al historial
        conversationHistory.push({
          role: "assistant",
          content: finalResponse
        });
        
        // ✅ TERMINAR LOOP
        continueLoop = false;
        
        // Mantener solo los últimos 20 mensajes
        if (conversationHistory.length > 20) {
          conversationHistory.splice(0, conversationHistory.length - 20);
          if (conversationHistory[0].role !== 'user') {
            let firstUser = conversationHistory.find(element => element.role === 'user');
            if (firstUser) {
              conversationHistory.splice(0, conversationHistory.indexOf(firstUser));
            }
          }
        }
        
        console.log(`🤖 Respuesta final: ${finalResponse}`);
        console.log(`⏱️ [TOTAL] Procesamiento completo: ${Date.now() - _t0}ms`);

        // ============================================================
        // V25.0 - MÉTRICAS DE RENDIMIENTO
        // ============================================================
        if (USAR_MULTI_PROMPT && clasificacion) {
          console.log('\n' + '-'.repeat(40));
          console.log('📈 MÉTRICAS V25.0:');
          console.log('   Acción clasificada: ' + clasificacion.accion);
          console.log('   Usó fallback: ' + usarFallback);
          console.log('   Iteraciones: ' + iteration);
          console.log('   Prompt tokens aprox: ' + (usarFallback ? '~5000' : '~500-1500'));
          console.log('-'.repeat(40) + '\n');
        }

        // ============================================================
        // RETORNAR RESPUESTA
        // ============================================================
        return {
          success: true,
          data: {
            conversationId,
            response: isGetPDF ? pdfData.content : finalResponse,
            fileName: isGetPDF ? pdfData.name : "",
            userId: userId,
            senderName,
            originalMessage: messageContent,
            // V25.0: Incluir metadata de clasificación
            clasificacion: USAR_MULTI_PROMPT ? {
              accion: clasificacion ? clasificacion.accion : null,
              sub_accion: clasificacion ? clasificacion.sub_accion : null,
              usarFallback: usarFallback
            } : null
          },
          message: "Mensaje procesado correctamente"
        };
      }
    }
    
    // ============================================================
    // LÍMITE DE ITERACIONES ALCANZADO
    // ============================================================
    if (iteration >= MAX_ITERATIONS) {
      console.error(`⚠️ Límite de ${MAX_ITERATIONS} iteraciones alcanzado`);
      const errorMsg = "Se alcanzó el límite de procesamiento de tu solicitud. Por favor, intenta reformular tu pregunta.";
      return {
        success: true,
        data: { conversationId, response: errorMsg, fileName: '', userId, senderName, originalMessage: messageContent },
        message: `Límite de ${MAX_ITERATIONS} iteraciones alcanzado`
      };
    }

  } catch (error) {
    console.error('❌ Error procesando webhook:', error);
    toggleTyping(webhookData.token, webhookData.account_id, webhookData.conversation_id, 'off', webhookData.instance_url);
    // El detalle técnico va solo en nota privada; el cliente recibe un mensaje legible
    notificarErrorProcesamiento(webhookData, error);
    return {
      success: false,
      error: "Disculpa, tuve un problema técnico procesando tu mensaje.",
      details: error.message
    };
  }
  }); // fin runWithCrmContext
}

// ============================================================
// NOTAS DE IMPLEMENTACIÓN
// ============================================================
/*

CAMBIOS CLAVE:

1. ✅ TOOL-CALLING LOOP REAL
   - Permite múltiples rondas de tool calls
   - Ronda 1: resolver_canonico
   - Ronda 2: buscar_productos
   - Ronda N: generar respuesta final

2. ✅ MISMO MODELO EN TODAS LAS RONDAS
   - model: "gpt-4o" en TODAS las llamadas
   - No hay cambio a gpt-3.5-turbo

3. ✅ TOOLS REGISTRADAS EN CADA ITERACIÓN
   - tools: functionDefinitions en cada llamada
   - tool_choice: "auto" siempre

4. ✅ TERMINA CUANDO NO HAY MÁS TOOL CALLS
   - El modelo decide cuándo generar respuesta final
   - No hay "segunda llamada" hardcodeada

5. ✅ LÍMITE DE SEGURIDAD
   - MAX_ITERATIONS = 10 para evitar loops infinitos

FLUJO ESPERADO:

Usuario: "vendes azucar"

Iteración 1:
  GPT-4o → tool_calls: [resolver_canonico("azucar")]
  Ejecutar → { token_canonico: "AZUCAR" }
  Continuar loop

Iteración 2:
  GPT-4o → tool_calls: [buscar_productos("AZUCAR")]
  Ejecutar → { data: [...productos] }
  Continuar loop

Iteración 3:
  GPT-4o → sin tool_calls
  Generar respuesta: "Aquí están los productos de azúcar: 1) ..."
  Terminar loop
  
✅ Retornar respuesta

*/

const getHooksCrm = async (token, account_id, instanceUrl) => {
    const cacheKey = `hooks_crm_${account_id}`;
    const cached = getCached(cacheKey);
    if (cached) {
      console.log('⚡ getHooksCrm: usando cache');
      return cached;
    }

    let url = `${resolverUrlBase(instanceUrl)}api/v1/accounts/${account_id}/integrations/apps/daiko`;
    console.log('getHooksCrm url:', url);
    let config = {
      method: "get",
      url,
      headers: { api_access_token: token },
    };
    let data = (await getApiData(config)).data;
    setCache(cacheKey, data.hooks);
    return data.hooks;
}

const getOPENAI_APIKEY = async (token, account_id, instanceUrl) => {
  const cacheKey = `openai_key_${account_id}`;
  const cached = getCached(cacheKey);
  if (cached) {
    console.log('⚡ getOPENAI_APIKEY: usando cache');
    return cached;
  }

  let url = `${resolverUrlBase(instanceUrl)}api/v1/accounts/${account_id}/integrations/apps/openai`;
  let config = {
    method: "get",
    url,
    headers: { api_access_token: token },
  };
  let data = (await getApiData(config)).data;
  setCache(cacheKey, data.hooks);
  return data.hooks;
}

const getMessages = async (token, account_id, conversation_id, contextStr, instanceUrl) => {
  let url = `${resolverUrlBase(instanceUrl)}api/v1/accounts/${account_id}/conversations/${conversation_id}/messages`;
  console.log(url);
  let headers = {};
  headers = {
    api_access_token: token,
  }
  let config = {
    method: "get",
    url,
    headers,
  };
  let data = (await getApiData(config)).data;
  let messages = [];
  for (var idx = 0; idx < data.payload.length; idx++) {
    let item = data.payload[idx];
    let addMessage = true;
    if (item.message_type != 0) {
      if (item.content && item.content.includes(fuenteWeb)) { addMessage = false; }
    }
    if (idx == data.payload.length - 1) {
      messages.push({ role: 'system', content: contextStr });
    }
    if (!item.content) { continue; }
    if (addMessage || true) {
      messages.push({
        role: (item.message_type != 0 ? 'assistant' : 'user'),
        content: item.content
      });
    }
  }
  /*
  messages.push({
    role: 'user',
    content: data.payload[data.payload.length -1].content
  })
  */
  messages.splice(0, messages.length - 10);
  idx = -1;
  for (var i = messages.length - 1; i >= 0; i--) {
    let message = messages[i];
    if (message.role != 'user' && (message.content.includes('conversación nueva') || message.content.includes('conversacion nueva') || message.content.includes('nueva conversación') || message.content.includes('nueva conversacion'))) {
      idx = i;
      break;
    }
  }
  console.log(idx, messages.length);
  if (idx != -1) { messages.splice(0, idx + 1); }
  console.log(idx, messages.length);
  // console.log(messages);
  console.log({ msg1: messages[0] || '', ["msg" + messages.length]: messages[messages.length - 1] || '' });
  return messages;
}

// ============================================================
// KNOWLEDGE BASE DIRECTIVE - POST /accounts/:id/knowledge_base/directive
// Cliente para el endpoint nuevo de Chatwoot (rama feat/kbase_directive_api,
// sin desplegar todavía) que expone la búsqueda + redacción de
// @buscar_predefinidas fuera de una conversación real.
// Único directive soportado en esta versión: "@buscar_predefinidas" sin
// argumento de grupo. No usa getApiData a propósito: un 401 acá indica un
// problema de config del token (no algo transitorio), así que no conviene
// reintentarlo automáticamente.
// ============================================================
const REASONES_NO_RESOLUCION = new Set(['no_directive', 'embedding_failed', 'no_match', 'llm_empty']);

const buscarPredefinidas = async (token, account_id, queryTexto, opciones = {}, instanceUrl) => {
  const { contact_name, limit, threshold, compose = true } = opciones;

  const body = { directive: '@buscar_predefinidas', query: queryTexto, compose };
  if (contact_name !== undefined) body.contact_name = contact_name;
  if (limit !== undefined) body.limit = limit;
  if (threshold !== undefined) body.threshold = threshold;

  const url = `${resolverUrlBase(instanceUrl)}api/v1/accounts/${account_id}/knowledge_base/directive`;
  let response;
  try {
    response = await axios({
      method: 'post',
      url,
      headers: {
        'Content-Type': 'application/json',
        api_access_token: token,
      },
      data: body,
      timeout: 30000,
    });
  } catch (error) {
    const status = error.response?.status;
    const detalle = error.response?.data?.message || error.response?.data || error.message;
    throw new Error(`buscarPredefinidas: fallo HTTP ${status ?? ''} contra ${url} — ${JSON.stringify(detalle)}`);
  }

  const data = response.data;

  if (!data.resolved) {
    if (!REASONES_NO_RESOLUCION.has(data.reason)) {
      console.warn('⚠️ buscarPredefinidas: reason no reconocido, revisar contrato:', data.reason);
    } else if (data.reason === 'no_directive' || data.reason === 'embedding_failed') {
      // Señal de mala config (directiva/cuenta) más que de "no hay respuesta" normal.
      console.warn(`⚠️ buscarPredefinidas [${data.reason}] cuenta=${account_id}`);
    } else {
      console.log(`ℹ️ buscarPredefinidas [${data.reason}] cuenta=${account_id}`);
    }
  }

  return data;
};

// El content de cada respuesta predefinida viene como "TÍTULO: cuerpo real"
// (el título/short_code duplicado al inicio del texto). Se recorta solo si
// coincide exacto con el title o short_code del item - operación mecánica
// de texto, no reescritura, así que no hay riesgo de alterar el contenido
// real escrito por el negocio.
function limpiarContenidoPredefinida(item) {
  const contenido = (item && item.content) || '';
  const etiquetas = [item && item.title, item && item.metadata && item.metadata.short_code].filter(Boolean);
  for (const etiqueta of etiquetas) {
    const prefijo = `${etiqueta}:`;
    if (contenido.toUpperCase().startsWith(prefijo.toUpperCase())) {
      return contenido.slice(prefijo.length).trim();
    }
  }
  return contenido;
}

// Le da tono conversacional al texto literal de una respuesta predefinida,
// SIN agregar ningún dato que no esté ya en ese texto. Se usa un LLM propio
// (no el compose de Chatwoot, que ya demostró inventar datos) con un prompt
// que trata el content como única fuente de verdad permitida. Si la llamada
// falla o devuelve algo vacío, se regresa el texto literal tal cual - nunca
// se bloquea la respuesta por esto, y nunca se pierde la garantía de "no
// inventar" del texto fuente.
async function redactarRespuestaPredefinida(openaiClient, contenidoLiteral, preguntaUsuario, nombreCliente) {
  try {
    const respuesta = await openaiClient.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [
        {
          role: 'system',
          content: `Eres un asistente de ventas cálido y natural. Tu única tarea es redactar de forma conversacional el TEXTO FUENTE para responder la pregunta del cliente.

REGLA ABSOLUTA: no agregues, cambies ni infieras ningún dato (horarios, precios, fechas, nombres, direcciones, links, cifras) que no esté escrito literalmente en el TEXTO FUENTE. Si el TEXTO FUENTE no cubre algo que el cliente preguntó, simplemente no lo menciones - nunca completes con una suposición "razonable". Puedes reordenar la información, resumir la redacción o agregar cortesía breve (saludo, "con gusto", etc.), pero cada dato concreto de tu respuesta debe poder encontrarse tal cual en el TEXTO FUENTE.

Máximo 3 oraciones. Sin markdown ni símbolos especiales.`
        },
        {
          role: 'user',
          content: `Pregunta del cliente: "${preguntaUsuario}"${nombreCliente ? `\nNombre del cliente: ${nombreCliente}` : ''}\n\nTEXTO FUENTE (única fuente de datos permitida):\n${contenidoLiteral}`
        }
      ],
      temperature: 0.3,
      max_tokens: 300
    });
    const texto = respuesta.choices[0] && respuesta.choices[0].message && respuesta.choices[0].message.content && respuesta.choices[0].message.content.trim();
    return texto || contenidoLiteral;
  } catch (error) {
    console.error('❌ Error redactando respuesta predefinida, se usa el texto literal:', error.message);
    return contenidoLiteral;
  }
}

/*
const sendMessage = async (token, account_id, conversation_id, messageData) => {
  let frmData = new FormData();
  let headers = {};
  frmData.append('content', messageData)
  headers = {
    api_access_token: token,
    ...frmData.getHeaders(),
  }
  let config = {
    method: "post",
    url: `${urlWA}api/v1/accounts/${account_id}/conversations/${conversation_id}/messages`,
    headers,
    data: frmData,
  };
  let data = (await getApiData(config)).data;
  return data;
};
*/



/*

const sendMessage = async (token, account_id, conversation_id, messageData, fileName = '') => {
console.log({Ln: 343, obj: "sendMessage"});
  let frmData = new FormData();
  let headers = {};
console.log({Ln: 346, obj: "sendMessage"});
  if (fileName != '') {
console.log({Ln: 348, obj: "sendMessage"});
    let bufferData = Buffer.from(messageData, 'base64');
console.log({Ln: 350, obj: "sendMessage"});
    let readableStream = new Readable();
console.log({Ln: 352, obj: "sendMessage"});
    readableStream._read = () => {};
    readableStream.push(bufferData);
    readableStream.push(null);
console.log({Ln: 360, obj: "sendMessage"});
    frmData.append("attachments[]", readableStream, { filename: fileName });
    headers = {
      api_access_token: token,
      file_type: "application/pdf",
      "content-type": "multipart/form-data; boundary=----WebKitFormBoundary",
      ...frmData.getHeaders(),
    }
  } else {
    frmData.append('content', messageData)
    headers = {
      api_access_token: token,
      ...frmData.getHeaders(),
    }
  }
  console.log({Ln: 375, obj: "sendMessage"});
  let config = {
    method: "post",
    url: `${urlWA}api/v1/accounts/${account_id}/conversations/${conversation_id}/messages`,
    headers,
    data: frmData,
  };
  console.log({Ln: 382, obj: "sendMessage", config});
  let data = (await getApiData(config));
  console.log({Ln: 384, data});
  return data.data;  
};
*/

const sendMessage = async (token, account_id, conversation_id, messageData, fileName = '', isPrivate = false, instanceUrl) => {

  const frmData = new FormData();

  if (isPrivate) {
    frmData.append('private', 'true');
  }

  if (fileName !== '') {
    
    // Convertir base64 a buffer
    const bufferData = Buffer.from(messageData, 'base64');
    
    // Crear stream del buffer
    const readableStream = new Readable();
    readableStream._read = () => {};
    readableStream.push(bufferData);
    readableStream.push(null);
    
    // Agregar el archivo al FormData
    // IMPORTANTE: Chatwoot espera 'attachments[]' (con corchetes)
    frmData.append('attachments[]', readableStream, {
      filename: fileName,
      contentType: 'application/pdf'
    });
    
    // Opcionalmente agregar un mensaje de texto
    frmData.append('content', 'Documento adjunto');
    
  } else {
    // Solo mensaje de texto
    frmData.append('content', messageData);
  }
  
  
  // Configuración de la petición
  const config = {
    method: "post",
    url: `${resolverUrlBase(instanceUrl)}api/v1/accounts/${account_id}/conversations/${conversation_id}/messages`,
    headers: {
      'api_access_token': token,
      ...frmData.getHeaders() // Esto incluye el content-type correcto con boundary
    },
    data: frmData,
    maxContentLength: Infinity,
    maxBodyLength: Infinity
  };
  
  
  try {
    const response = await getApiData(config);
    
    return response.data;
  } catch (error) {
    
    throw error;
  }
};


  async function enviarMensajeWebhook(webhookData) {
    try {
      // Extraer información del webhook de Chatwoot
      let data = await sendMessage(webhookData.token,
        webhookData.account_id,
        webhookData.conversation_id,
        webhookData.data.response, webhookData.data.fileName, webhookData.data.private || false,
        webhookData.instance_url);
      
      
      /*
      return {
        success: true,
        data: {
          conversationId,
          messageContent,
          senderId,
          senderName,
          messageType,
          inboxId,
          inboxName
        },
        message: "Datos extraídos correctamente del webhook"
      };
      */
    } catch (error) {
      console.log({error});
      return {
        success: false,
        message: `Error al extraer datos del webhook: ${error.message}`
      };
    }
  }

  module.exports = {
    extraerDatosWebhook,
    procesarMensajeWebhook,
    enviarMensajeWebhook,
    getHooksCrm,  // DEV0001 Integracion Whatsapp - 24 oct
    buscarPredefinidas
  };
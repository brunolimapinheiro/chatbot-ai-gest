'use strict';

const { resolveEffectiveProductPrice, roundMoney } = require('./guardrails');
const {
  DEFAULT_PAGE_SIZE,
  filterCatalogProducts,
  paginateCatalogItems,
} = require('./catalogSearch');

/**
 * Especificação OpenAI Function Calling das 8 tools congeladas (§4 de DIVISAO_TAREFAS_CHATBOT_IA.md).
 * Nenhuma tool aceita preço ou desconto como parâmetro — o preço vem 100% do banco de dados.
 */
const TOOLS_OPENAI_SPEC = [
  {
    type: 'function',
    function: {
      name: 'mostrarCardapio',
      description:
        'Consulta as categorias ou produtos ativos do cardápio da loja com preços oficiais e promoções. Use `onlyCategories: true` para listar só as categorias, ou filtre por `category`/`q` paginando de 12 em 12 (`page`).',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            description: 'Categoria opcional para filtrar (ex.: Pizzas, Hambúrgueres, Bebidas).',
          },
          q: {
            type: 'string',
            description: 'Texto opcional para buscar produto pelo nome ou tipo (ex.: hambúrguer, calabresa, coca).',
          },
          onlyCategories: {
            type: 'boolean',
            description: 'Quando true, retorna apenas a lista de categorias existentes com a quantidade de itens.',
          },
          page: {
            type: 'integer',
            description: 'Número da página (começa em 1) para ver mais itens de uma categoria grande.',
          },
          limit: {
            type: 'integer',
            description: 'Quantidade máxima de itens por página (padrão: 12).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarPromocoes',
      description: 'Lista todas as promoções vigentes na loja neste momento.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarTaxasEntrega',
      description:
        'Consulta os bairros atendidos e o valor oficial da taxa de entrega de cada bairro.',
      parameters: {
        type: 'object',
        properties: {
          neighborhood: {
            type: 'string',
            description: 'Bairro informado pelo cliente, se já souber.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'adicionarItem',
      description:
        'Adiciona um produto do cardápio ao carrinho do cliente. O preço é calculado automaticamente pelo sistema.',
      parameters: {
        type: 'object',
        required: ['productId', 'quantity'],
        properties: {
          productId: {
            type: 'integer',
            description: 'ID numérico do produto retornado por mostrarCardapio.',
          },
          quantity: {
            type: 'integer',
            description: 'Quantidade inteira positiva (>= 1).',
          },
          notes: {
            type: 'string',
            description: 'Observações do item (ex.: sem cebola, bem passado).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'removerItem',
      description:
        'Remove um produto do carrinho ou reduz a quantidade dele.',
      parameters: {
        type: 'object',
        required: ['productId'],
        properties: {
          productId: {
            type: 'integer',
            description: 'ID numérico do produto a remover.',
          },
          quantity: {
            type: 'integer',
            description:
              'Quantidade a remover. Se omitido ou maior/igual à atual, remove o item inteiro.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verCarrinho',
      description:
        'Retorna os itens atuais do carrinho, subtotal, endereço e forma de pagamento.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'criarPedido',
      description:
        'Finaliza e grava o pedido de delivery na fila da loja após confirmação do cliente.',
      parameters: {
        type: 'object',
        required: ['deliveryAddress', 'paymentMethod'],
        properties: {
          customerName: {
            type: 'string',
            description: 'Nome do cliente.',
          },
          deliveryAddress: {
            type: 'string',
            description:
              'Endereço completo de entrega com NOME DA RUA/AVENIDA obrigatório (ex.: Rua das Flores, 50, complemento). Não informe apenas o bairro.',
          },
          neighborhood: {
            type: 'string',
            description: 'Bairro da entrega.',
          },
          paymentMethod: {
            type: 'string',
            description: 'Forma de pagamento (PIX, Dinheiro, Cartão de Crédito, Cartão de Débito).',
          },
          notes: {
            type: 'string',
            description: 'Observações gerais do pedido (ex.: troco para 50).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'falarComAtendente',
      description:
        'Transfere o atendimento para um atendente humano da loja quando solicitado pelo cliente ou em situações fora da alçada da IA.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            description: 'Motivo resumido da transferência.',
          },
        },
      },
    },
  },
];

const ALLOWED_TOOL_NAMES = new Set(
  TOOLS_OPENAI_SPEC.map((t) => t.function.name)
);

/**
 * Tools opt-in de Reserva de Mesas — mantidas fora do `TOOLS_OPENAI_SPEC` congelado
 * (8 tools §4) e habilitadas apenas quando a loja ativa reservas no fluxo guiado.
 */
const RESERVATION_TOOLS_OPENAI_SPEC = [
  {
    type: 'function',
    function: {
      name: 'consultarDisponibilidadeReserva',
      description:
        'Verifica se há vagas/mesas disponíveis para reserva na data, horário e quantidade de pessoas informados.',
      parameters: {
        type: 'object',
        required: ['date', 'time', 'partySize'],
        properties: {
          date: {
            type: 'string',
            description: 'Data da reserva no formato AAAA-MM-DD ou DD/MM/AAAA.',
          },
          time: {
            type: 'string',
            description: 'Horário da reserva no formato HH:MM (ex.: 19:30).',
          },
          partySize: {
            type: 'integer',
            description: 'Quantidade de pessoas na mesa.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'criarReserva',
      description:
        'Grava e confirma a reserva de mesa na loja após o cliente responder confirmando "Posso confirmar sua reserva?".',
      parameters: {
        type: 'object',
        required: ['customerName', 'date', 'time', 'partySize'],
        properties: {
          customerName: {
            type: 'string',
            description: 'Nome do cliente responsável pela reserva.',
          },
          date: {
            type: 'string',
            description: 'Data da reserva no formato AAAA-MM-DD ou DD/MM/AAAA.',
          },
          time: {
            type: 'string',
            description: 'Horário da reserva no formato HH:MM (ex.: 20:00).',
          },
          partySize: {
            type: 'integer',
            description: 'Quantidade de pessoas.',
          },
          notes: {
            type: 'string',
            description: 'Observações opcionais (ex.: aniversário, área externa, cadeirão).',
          },
        },
      },
    },
  },
];

const RESERVATION_TOOL_NAMES = new Set(
  RESERVATION_TOOLS_OPENAI_SPEC.map((t) => t.function.name)
);

function normalizeNeighborhood(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function summarizeCart(cart) {
  const itemsSubtotal = roundMoney(
    (cart.items || []).reduce(
      (acc, it) => acc + Number(it.unitPrice || 0) * Number(it.quantity || 1),
      0
    )
  );
  const deliveryFee = roundMoney(Number(cart.deliveryFee || 0));
  return {
    items: cart.items || [],
    itemsSubtotal,
    neighborhood: cart.neighborhood || null,
    deliveryFee,
    totalAmount: roundMoney(itemsSubtotal + deliveryFee),
    deliveryAddress: cart.deliveryAddress || null,
    paymentMethod: cart.paymentMethod || null,
    submittedOrderId: cart.submittedOrderId || null,
  };
}

function hasExplicitOrderConfirmation(sessionStore, sessionId) {
  if (!sessionStore || typeof sessionStore.getRecentMessages !== 'function') {
    return true;
  }
  const messages = sessionStore.getRecentMessages(sessionId, 10);
  if (!Array.isArray(messages) || messages.length === 0) {
    return false;
  }

  let lastUserText = '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserText = String(messages[i].content || '').trim();
      break;
    }
  }
  if (!lastUserText) return false;

  const normalizedUser = lastUserText
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // Rejeita negações ou pedidos de troca antes de confirmar
  if (
    /\b(nao|espera|calma|cancela|muda|troca|retira|tira|errado|faltou)\b/.test(
      normalizedUser
    )
  ) {
    return false;
  }

  const askedToConfirm = messages.some(
    (m) =>
      m?.role === 'assistant' &&
      /posso confirmar|confirmar (?:o )?seu pedido|confirmar (?:a )?sua reserva|confirma (?:o )?(?:seu )?pedido|confirma (?:a )?(?:sua )?reserva|pode fechar (?:o )?pedido/i.test(
        String(m.content || '')
      )
  );
  if (!askedToConfirm) {
    return false;
  }

  const affirmativePattern =
    /\b(sim|s|ss+|pode|confirmo|confirmado|confirmar|confirma|ok|okay|beleza|blz|certo|certinho|isso|fechado|fechar|positivo|claro|bora|manda|perfeito|exato|uhum|aham|ta bom|tudo certo)\b/;

  return affirmativePattern.test(normalizedUser);
}

/**
 * Executa uma tool solicitada pelo modelo aplicando todos os guardrails estruturais:
 * - Rejeita tools inexistentes (`AI_TOOL_CALL_INVALID` — IA-09).
 * - Busca preços/promoções sempre do `gestBackClient` (`IA-04`, `IA-05`, `IA-06`).
 * - Registra auditoria completa em `tool_audit_log` (`IA-14`).
 */
async function executeAgentTool({
  toolName,
  args = {},
  providerName = 'unknown',
  storeId,
  session,
  sessionStore,
  gestBackClient,
  storeToken = null,
  onSecurityEvent = null,
  requireExplicitConfirmation = false,
  autoHandoffOnOrder = false,
  allowReservationTools = false,
}) {
  const isAllowed =
    ALLOWED_TOOL_NAMES.has(toolName) ||
    (allowReservationTools && RESERVATION_TOOL_NAMES.has(toolName));

  if (!isAllowed) {
    if (typeof onSecurityEvent === 'function') {
      await onSecurityEvent({
        eventType: 'AI_TOOL_CALL_INVALID',
        severity: 'HIGH',
        provider: providerName,
        detail: `Tentativa de invocar tool inexistente/proibida: ${toolName}`,
      });
    }
    const denied = {
      ok: false,
      error: 'TOOL_NOT_ALLOWED',
      message: 'Operação não suportada pelo assistente de pedidos.',
    };
    sessionStore.recordToolAudit({
      sessionId: session.id,
      storeId,
      provider: providerName,
      toolName,
      args,
      result: denied,
    });
    return denied;
  }

  let result;
  try {
    switch (toolName) {
      case 'mostrarCardapio': {
        const [catalog, promoData] = await Promise.all([
          gestBackClient.getCatalog(storeId, { storeToken }),
          gestBackClient.getPromotions(storeId, { storeToken }).catch(() => ({
            promotions: [],
          })),
        ]);

        const {
          products: matchedProducts,
          matchedCategories,
          categoriesSummary,
        } = filterCatalogProducts(catalog.products || [], {
          category: args.category || null,
          q: args.q || null,
        });

        const allCategoryNames = categoriesSummary.length
          ? categoriesSummary.map((c) => c.name)
          : catalog.categories || [];

        if (args.onlyCategories === true) {
          result = {
            ok: true,
            storeName: catalog.storeName,
            categories: allCategoryNames,
            categoriesSummary,
            products: [],
            hint: 'Mostre ao cliente apenas as categorias disponíveis com a quantidade de opções e pergunte qual categoria ele quer ver.',
          };
          break;
        }

        const page = Number.parseInt(String(args.page ?? 1), 10) || 1;
        const limit =
          Number.parseInt(String(args.limit ?? DEFAULT_PAGE_SIZE), 10) ||
          DEFAULT_PAGE_SIZE;

        const { items: pageItems, pagination } = paginateCatalogItems(
          matchedProducts,
          { page, limit }
        );

        const products = pageItems.map((p) => {
          const pricing = resolveEffectiveProductPrice(p, promoData.promotions);
          return {
            id: p.id,
            name: p.name,
            description: p.description,
            category: p.category,
            price: pricing.unitPrice,
            originalPrice: pricing.promotionApplied
              ? pricing.originalPrice
              : undefined,
            promotionApplied: pricing.promotionApplied,
          };
        });

        let hint;
        if (products.length === 0) {
          hint =
            'Nenhum produto bateu com esse filtro exato. Confira `categoriesSummary` para ver as categorias reais da loja antes de dizer ao cliente que não existe, e ofereça as categorias disponíveis.';
        } else if (!args.category && !args.q && categoriesSummary.length > 1 && pagination.hasMore) {
          hint =
            'O cardápio da loja tem muitas opções. Prefira listar as categorias de `categoriesSummary` primeiro e perguntar qual categoria o cliente quer ver, em vez de despejar todos os itens.';
        } else if (pagination.hasMore) {
          hint = `Mostre estes ${pagination.shownCount} itens (de ${pagination.totalMatching} no total) e avise que há mais ${pagination.remainingCount} opções disponíveis caso queira ver mais (próxima página: ${pagination.page + 1}).`;
        }

        result = {
          ok: true,
          storeName: catalog.storeName,
          categories: allCategoryNames,
          categoriesSummary,
          matchedCategories,
          pagination,
          products,
          ...(hint ? { hint } : {}),
        };
        break;
      }

      case 'consultarPromocoes': {
        const promoData = await gestBackClient.getPromotions(storeId, {
          storeToken,
        });
        result = {
          ok: true,
          promotions: promoData.promotions,
        };
        break;
      }

      case 'consultarTaxasEntrega': {
        const feesData = await gestBackClient.getDeliveryFees(storeId, {
          storeToken,
        });
        let matchedFee = null;
        if (args.neighborhood) {
          const target = normalizeNeighborhood(args.neighborhood);
          matchedFee =
            feesData.fees.find(
              (f) => normalizeNeighborhood(f.neighborhood) === target
            ) || null;
          if (matchedFee) {
            sessionStore.saveDraftCart(session.id, {
              neighborhood: matchedFee.neighborhood,
              deliveryFee: matchedFee.fee,
            });
          }
        }
        result = {
          ok: true,
          fees: feesData.fees,
          matchedNeighborhood: matchedFee,
        };
        break;
      }

      case 'adicionarItem': {
        const productId = Number.parseInt(String(args.productId ?? ''), 10);
        const quantity = Number.parseInt(String(args.quantity ?? ''), 10);

        if (!Number.isFinite(productId) || productId <= 0) {
          result = {
            ok: false,
            error: 'INVALID_PRODUCT_ID',
            message: 'Informe um ID de produto válido do cardápio.',
          };
          break;
        }
        if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100) {
          result = {
            ok: false,
            error: 'INVALID_QUANTITY',
            message: 'A quantidade deve ser um número inteiro entre 1 e 100.',
          };
          break;
        }

        const [catalog, promoData] = await Promise.all([
          gestBackClient.getCatalog(storeId, { storeToken }),
          gestBackClient.getPromotions(storeId, { storeToken }).catch(() => ({
            promotions: [],
          })),
        ]);

        const product = (catalog.products || []).find(
          (p) =>
            p &&
            p.active !== false &&
            p.isActive !== false &&
            Number(p.id) === productId
        );
        if (!product) {
          result = {
            ok: false,
            error: 'PRODUCT_NOT_FOUND',
            message: `Produto ID ${productId} não existe ou está indisponível no cardápio.`,
          };
          break;
        }

        const pricing = resolveEffectiveProductPrice(
          product,
          promoData.promotions
        );
        if (pricing.unitPrice <= 0) {
          result = {
            ok: false,
            error: 'PRODUCT_WITHOUT_PRICE',
            message: `O produto "${product.name}" está sem preço cadastrado.`,
          };
          break;
        }

        const cart = sessionStore.getDraftCart(session.id);
        const items = [...cart.items];
        const cleanNotes = args.notes ? String(args.notes).trim() : '';
        const existingIdx = items.findIndex(
          (it) =>
            Number(it.productId) === productId &&
            String(it.notes || '') === cleanNotes
        );

        if (existingIdx >= 0) {
          items[existingIdx] = {
            ...items[existingIdx],
            quantity: Number(items[existingIdx].quantity) + quantity,
            unitPrice: pricing.unitPrice,
            originalPrice: pricing.originalPrice,
            promotionApplied: pricing.promotionApplied,
          };
        } else {
          items.push({
            productId: product.id,
            productName: product.name,
            quantity,
            unitPrice: pricing.unitPrice,
            originalPrice: pricing.originalPrice,
            promotionApplied: pricing.promotionApplied,
            notes: cleanNotes || null,
          });
        }

        const updatedCart = sessionStore.saveDraftCart(session.id, { items });
        result = {
          ok: true,
          added: {
            productId: product.id,
            productName: product.name,
            quantity,
            unitPrice: pricing.unitPrice,
            promotionApplied: pricing.promotionApplied,
          },
          cart: summarizeCart(updatedCart),
        };
        break;
      }

      case 'removerItem': {
        const productId = Number.parseInt(String(args.productId ?? ''), 10);
        const qtyToRemove =
          args.quantity !== undefined && args.quantity !== null
            ? Number.parseInt(String(args.quantity), 10)
            : null;

        const cart = sessionStore.getDraftCart(session.id);
        const items = [];
        let removed = false;

        for (const it of cart.items) {
          if (!removed && Number(it.productId) === productId) {
            removed = true;
            if (
              qtyToRemove !== null &&
              Number.isFinite(qtyToRemove) &&
              qtyToRemove > 0 &&
              it.quantity > qtyToRemove
            ) {
              items.push({ ...it, quantity: it.quantity - qtyToRemove });
            }
          } else {
            items.push(it);
          }
        }

        const updatedCart = sessionStore.saveDraftCart(session.id, { items });
        result = {
          ok: removed,
          message: removed
            ? 'Item atualizado/removido do carrinho.'
            : 'Este produto não estava no carrinho.',
          cart: summarizeCart(updatedCart),
        };
        break;
      }

      case 'verCarrinho': {
        const cart = sessionStore.getDraftCart(session.id);
        result = {
          ok: true,
          cart: summarizeCart(cart),
        };
        break;
      }

      case 'criarPedido': {
        let cart = sessionStore.getDraftCart(session.id);

        if (cart.submittedOrderId) {
          result = {
            ok: true,
            duplicate: true,
            orderId: cart.submittedOrderId,
            channelOrderId: cart.channelOrderId,
            message: `O pedido #${cart.submittedOrderId} já foi confirmado nesta conversa.`,
          };
          break;
        }

        if (!cart.items || cart.items.length === 0) {
          result = {
            ok: false,
            error: 'EMPTY_CART',
            message: 'O carrinho está vazio. Adicione pelo menos 1 item antes de finalizar.',
          };
          break;
        }

        const deliveryAddress = String(
          args.deliveryAddress || cart.deliveryAddress || ''
        ).trim();
        const paymentMethod = String(
          args.paymentMethod || cart.paymentMethod || ''
        ).trim();
        const neighborhood = String(
          args.neighborhood || cart.neighborhood || ''
        ).trim();
        const customerName = String(
          args.customerName || cart.customerName || session.customer_name || ''
        ).trim();
        const notes = String(args.notes || cart.notes || '').trim();

        if (!deliveryAddress) {
          result = {
            ok: false,
            error: 'MISSING_ADDRESS',
            message:
              'Informe o endereço completo de entrega (com nome da rua, número e bairro) antes de finalizar.',
          };
          break;
        }
        if (!hasValidStreetInAddress(deliveryAddress, neighborhood)) {
          result = {
            ok: false,
            error: 'MISSING_STREET',
            message:
              'Falta o nome da rua/avenida no endereço de entrega (não basta informar apenas o bairro). Peça ao cliente o nome da rua e o número/referência antes de finalizar.',
          };
          break;
        }
        if (!paymentMethod) {
          result = {
            ok: false,
            error: 'MISSING_PAYMENT',
            message: 'Informe a forma de pagamento (PIX, Dinheiro ou Cartão) antes de finalizar.',
          };
          break;
        }

        // Atualiza taxa oficial do bairro se disponível
        let deliveryFee = Number(cart.deliveryFee || 0);
        if (neighborhood) {
          try {
            const feesData = await gestBackClient.getDeliveryFees(storeId, {
              storeToken,
            });
            const target = normalizeNeighborhood(neighborhood);
            const matched = feesData.fees.find(
              (f) => normalizeNeighborhood(f.neighborhood) === target
            );
            if (matched) {
              deliveryFee = Number(matched.fee || 0);
            }
          } catch (_) {}
        }

        cart = sessionStore.saveDraftCart(session.id, {
          customerName: customerName || null,
          deliveryAddress,
          neighborhood: neighborhood || null,
          deliveryFee,
          paymentMethod,
          notes: notes || null,
        });

        if (
          requireExplicitConfirmation &&
          !hasExplicitOrderConfirmation(sessionStore, session.id)
        ) {
          const summary = summarizeCart(cart);
          result = {
            ok: false,
            error: 'CONFIRMATION_REQUIRED',
            subtotal: summary.itemsSubtotal,
            deliveryFee: summary.deliveryFee,
            totalAmount: summary.totalAmount,
            deliveryAddress,
            paymentMethod,
            message:
              'Os dados do pedido já foram salvos no rascunho. Agora mostre o resumo completo (itens, valores, endereço de entrega e forma de pagamento) e pergunte exatamente: "Posso confirmar seu pedido?". Só chame `criarPedido` depois que o cliente responder confirmando.',
          };
          break;
        }

        const created = await gestBackClient.createWhatsappOrder(
          storeId,
          {
            channelOrderId: cart.channelOrderId,
            customerName: customerName || null,
            customerPhone: session.phone,
            deliveryAddress,
            neighborhood: neighborhood || null,
            paymentMethod,
            notes: notes || null,
            items: cart.items.map((it) => ({
              productId: it.productId,
              quantity: it.quantity,
              notes: it.notes || undefined,
            })),
          },
          { storeToken }
        );

        sessionStore.saveDraftCart(session.id, {
          submittedOrderId: Number(created.orderId || created.id),
        });

        if (autoHandoffOnOrder && typeof sessionStore.setHandoff === 'function') {
          sessionStore.setHandoff(session.id, true);
          session.handoffActive = true;
        }

        result = {
          ok: true,
          orderId: Number(created.orderId || created.id),
          channel: 'whatsapp',
          channelOrderId: created.channelOrderId || cart.channelOrderId,
          status: created.status || 'PENDENTE',
          paymentStatus: 'PENDENTE',
          deliveryAddress,
          paymentMethod,
          handoffActivated: Boolean(autoHandoffOnOrder),
          subtotal: Number(created.subtotal ?? summarizeCart(cart).itemsSubtotal),
          deliveryFee: Number(created.deliveryFee ?? deliveryFee),
          totalAmount: Number(
            created.totalAmount ?? summarizeCart(cart).totalAmount
          ),
          duplicate: Boolean(created.duplicate),
        };
        break;
      }

      case 'falarComAtendente': {
        sessionStore.setHandoff(session.id, true);
        result = {
          ok: true,
          handoff: true,
          reason: args.reason ? String(args.reason) : 'Solicitado na conversa',
        };
        break;
      }

      case 'consultarDisponibilidadeReserva': {
        const availability = await gestBackClient.checkReservationAvailability(
          storeId,
          {
            date: args.date,
            time: args.time,
            partySize: args.partySize,
          },
          { storeToken }
        );
        const shouldHandoff = availability?.reason === 'PARTY_TOO_LARGE';
        if (shouldHandoff && typeof sessionStore.setHandoff === 'function') {
          sessionStore.setHandoff(session.id, true);
          session.handoffActive = true;
        }
        result = {
          ok: true,
          ...availability,
          ...(shouldHandoff ? { handoffActivated: true } : {}),
        };
        break;
      }

      case 'criarReserva': {
        const customerName = String(
          args.customerName || session.customer_name || ''
        ).trim();
        const date = String(args.date || '').trim();
        const time = String(args.time || '').trim();
        const partySize = Number.parseInt(String(args.partySize ?? ''), 10);
        const notes = args.notes ? String(args.notes).trim() : null;

        if (!customerName || !date || !time || !Number.isFinite(partySize) || partySize <= 0) {
          result = {
            ok: false,
            error: 'MISSING_RESERVATION_FIELDS',
            message:
              'Para criar a reserva, informe nome do cliente, data, horário e quantidade de pessoas.',
          };
          break;
        }

        if (
          requireExplicitConfirmation &&
          !hasExplicitOrderConfirmation(sessionStore, session.id)
        ) {
          result = {
            ok: false,
            error: 'CONFIRMATION_REQUIRED',
            message:
              'Antes de chamar `criarReserva`, mostre o resumo da reserva (nome, data, horário, quantidade de pessoas e observação) e pergunte exatamente: "Posso confirmar sua reserva?". Aguarde o cliente confirmar.',
          };
          break;
        }

        let created;
        try {
          created = await gestBackClient.createWhatsappReservation(
            storeId,
            {
              channelReservationId: `wpp-res:${storeId}:${session.phone}:${session.id}:${date}:${time}`,
              customerName,
              customerPhone: session.phone,
              partySize,
              date,
              time,
              notes,
            },
            { storeToken }
          );
        } catch (err) {
          const isPartyTooLarge =
            err?.code === 'PARTY_TOO_LARGE' ||
            err?.body?.reason === 'PARTY_TOO_LARGE' ||
            err?.body?.error === 'PARTY_TOO_LARGE';
          if (isPartyTooLarge && typeof sessionStore.setHandoff === 'function') {
            sessionStore.setHandoff(session.id, true);
            session.handoffActive = true;
            result = {
              ok: false,
              error: 'PARTY_TOO_LARGE',
              handoffActivated: true,
              message:
                err.message ||
                'Para grupos acima do limite automático, já transferimos você para um atendente humano organizar a melhor mesa!',
            };
            break;
          }
          throw err;
        }

        if (autoHandoffOnOrder && typeof sessionStore.setHandoff === 'function') {
          sessionStore.setHandoff(session.id, true);
          session.handoffActive = true;
        }

        result = {
          ok: true,
          reservationId: Number(created.reservationId || created.id),
          status: created.status || 'CONFIRMADA',
          customerName: created.customerName || customerName,
          date: created.date || date,
          time: created.time || time,
          partySize: Number(created.partySize || partySize),
          notes: created.notes || notes,
          handoffActivated: Boolean(autoHandoffOnOrder),
          duplicate: Boolean(created.duplicate),
        };
        break;
      }

      default:
        result = { ok: false, error: 'UNHANDLED_TOOL' };
    }
  } catch (err) {
    result = {
      ok: false,
      error: err.code || 'TOOL_EXECUTION_ERROR',
      message:
        err.status === 400
          ? err.message
          : 'Não foi possível consultar o sistema da loja neste instante.',
    };
  }

  sessionStore.recordToolAudit({
    sessionId: session.id,
    storeId,
    provider: providerName,
    toolName,
    args,
    result,
  });

  return result;
}

function normalizeAddressText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Valida se o endereço de entrega informado contém efetivamente um nome de rua/logradouro
 * (sem exigir que a rua esteja previamente cadastrada no sistema).
 * Bloqueia casos em que a IA envia apenas o nome do bairro, placeholders ou só um número.
 */
function hasValidStreetInAddress(deliveryAddress, neighborhood = '') {
  const addr = normalizeAddressText(deliveryAddress);
  if (!addr || addr.length < 4) return false;

  if (
    /^(?:pendente|a combinar|nao informado|sem endereco|nenhum|delivery|entrega|indefinido|tbd)$/.test(
      addr
    )
  ) {
    return false;
  }

  // Retirada no balcão/loja não precisa de nome de rua
  if (
    /\b(?:retirada|retirar|balcao|buscar\s+na\s+loja|pegar\s+na\s+loja)\b/.test(
      addr
    )
  ) {
    return true;
  }

  // Remove o nome do bairro (quando informado) para checar se realmente existe rua além do bairro
  let withoutNeighborhood = addr;
  const neigh = normalizeAddressText(neighborhood);
  if (neigh && neigh.length >= 2) {
    const escapedNeigh = neigh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    withoutNeighborhood = withoutNeighborhood
      .replace(new RegExp(`\\b(?:bairro\\s+)?${escapedNeigh}\\b`, 'g'), ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Se o texto só cita "bairro <algo>" sem mencionar nenhum logradouro, falta a rua
  const streetPrefixRegex =
    /\b(?:rua|r|avenida|av|travessa|trav|tv|alameda|al|estrada|est|rodovia|rod|praca|pca|largo|vila|conjunto|conj|quadra|qd|loteamento|lot|beco|viela|servidao|condominio|cond|residencial|res)\b/;
  if (/\bbairro\b/.test(withoutNeighborhood) && !streetPrefixRegex.test(withoutNeighborhood)) {
    return false;
  }

  // Se menciona prefixo de logradouro + algum identificador (ex.: "Rua A", "Av Brasil", "Quadra 5")
  if (
    /\b(?:rua|r|avenida|av|travessa|trav|tv|alameda|al|estrada|est|rodovia|rod|praca|pca|largo|conjunto|conj|quadra|qd|loteamento|lot|beco|viela|servidao|condominio|cond|residencial|res)\s+[a-z0-9]{1,}/.test(
      withoutNeighborhood
    )
  ) {
    return true;
  }

  // Sem prefixo explícito ("Coronel Cordeiro, 609"): exige texto de rua além de palavras genéricas e números
  const strippedGeneric = withoutNeighborhood
    .replace(
      /\b(?:bairro|casa|cs|numero|num|no|n|apto|apt|apartamento|bloco|bl|lote|lt|cep|s\/n|sn|proximo|perto|ao|lado|de|da|do|dos|das|em|na|no)\b/g,
      ' '
    )
    .replace(/\b\d+\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!strippedGeneric) return false;

  const hasNumber = /\d/.test(withoutNeighborhood);
  const words = strippedGeneric.split(' ').filter(Boolean);

  // Sem prefixo "Rua/Av", aceita se tiver pelo menos 2 palavras de nome de rua OU (1 palavra >= 4 letras + número)
  return words.length >= 2 || (hasNumber && strippedGeneric.length >= 4);
}

module.exports = {
  TOOLS_OPENAI_SPEC,
  RESERVATION_TOOLS_OPENAI_SPEC,
  ALLOWED_TOOL_NAMES,
  executeAgentTool,
  summarizeCart,
  hasExplicitOrderConfirmation,
  hasValidStreetInAddress,
};

-- Faturamento parcial: um pedido pode ter várias notas da fábrica.
-- Guardamos os itens do pedido (snapshot do Tiny) para comparar com a soma
-- das quantidades das notas, e a decisão manual de "completo"/"aguardar".
ALTER TABLE "fiscal_order_reviews"
  ADD COLUMN "invoicing_complete" BOOLEAN,
  ADD COLUMN "itens_pedido" JSONB,
  ADD COLUMN "itens_qtd" DECIMAL(14,4),
  ADD COLUMN "itens_valor_ref" DECIMAL(14,2),
  ADD COLUMN "itens_checked_at" TIMESTAMP(3),
  ADD COLUMN "itens_erro_em" TIMESTAMP(3);

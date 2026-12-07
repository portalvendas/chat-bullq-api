-- Taxas de pagamento (cartão/Pix/boleto) por vigência, cadastradas em "Configurar".
ALTER TABLE "fiscal_close_configs" ADD COLUMN "taxas" JSONB;

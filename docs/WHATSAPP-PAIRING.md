# Reconexão das linhas do WhatsApp

O painel acompanha o QR Code enquanto a tentativa de conexão está aberta. A imagem é consultada novamente a cada três segundos, removida em falhas de atualização e encerrada quando a linha conecta, a tentativa termina ou o operador fecha o painel. Uma tentativa dura no máximo três minutos. Esse limite do painel não representa a validade individual de cada código.

Em Configurações → Linhas do WhatsApp, clique em **Reconectar (QR Code)** na linha desconectada. No WhatsApp do celular correspondente, abra **Aparelhos conectados → Conectar aparelho** e leia o código que está sendo exibido. Aguarde a indicação **Linha conectada com sucesso**. Fechar a imagem encerra o acompanhamento no painel, sem desconectar linhas.

O acompanhamento consulta somente a tentativa iniciada pelo operador. Se o provedor fechar a conexão, o painel apresenta o resultado e exige uma nova ação explícita. Ele não executa logout, exclui sessões ou reinicia uma linha automaticamente. Reconectar preserva a configuração operacional e as campanhas pausadas.

## Correção do protocolo de pareamento

A imagem Evolution API 2.3.7 instalada inclui Baileys 7.0.0-rc.9, anterior ao tratamento de `companion_reg_refresh`. O WhatsApp pode invalidar o segredo anunciado no QR de um dispositivo ainda não pareado. A correção aceita em [WhiskeySockets/Baileys #3020](https://github.com/WhiskeySockets/Baileys/pull/3020), em 08/12/2026, renova esse segredo, emite a atualização para persistência e redesenha o QR usando a mesma referência. Sessões já pareadas não passam por essa renovação.

`deploy/patch-baileys-qr.mjs` adapta essa correção ao código compilado da versão instalada. A aplicação exige SHA256 exato dos dois arquivos revisados e falha diante de outra versão. A mudança mantém o formato de QR, dependências e esquema de sessões existentes. A verificação `deploy/verify-baileys-qr.mjs` exercita o código corrigido com eventos sintéticos, sem rede, sessões reais ou envio de mensagens.

Construa a imagem usando `deploy/Dockerfile.evolution-qr` e uma imagem base local previamente conferida. Teste a imagem sem rede antes da publicação. `EVOLUTION_IMAGE` permite selecionar a imagem corrigida no Compose; sem essa variável, permanece a imagem padrão. Registre o ID da imagem original e da candidata.

A publicação exige backup consistente dos dados do bot, banco do provedor e sessões, envio e retenção suspensos durante a manutenção, verificação da campanha pausada e ausência de mensagens em andamento. Recrie somente o conector e o bot, preservando volumes, PostgreSQL, Redis e gateway. Confirme que as linhas anteriormente abertas voltaram a abrir. Em falha, restaure a imagem anterior e preserve os dados correntes. A leitura real do QR pelo celular continua necessária para vincular as linhas desconectadas.

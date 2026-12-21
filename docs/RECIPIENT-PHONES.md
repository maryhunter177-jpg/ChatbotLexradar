# Telefones alternativos por contato

O resumo de Remessas mostra falhas e pendentes em todas as remessas filtradas, incluindo registros fora da página atual. Pendentes inclui mensagens na fila e em processamento.

Ao preparar uma nova remessa ou um reenvio, a opção **Até 3, após rejeição do destinatário** utiliza no máximo três telefones distintos do cadastro. O próximo só é tentado quando o provedor confirma que o telefone atual não foi reconhecido no WhatsApp. O primeiro envio confirmado encerra as tentativas desse contato. Timeout, falha de conexão, credenciais, erro genérico ou limite do provedor não autorizam passar a outro telefone.

Cada tentativa respeita o intervalo da campanha, o rodízio e a janela de envio. Números bloqueados, removidos do cadastro ou já utilizados por outro contato da mesma remessa são excluídos das alternativas. A lista é congelada na preparação e sobrevive ao reinício do bot. Uma tentativa incerta permanece para conferência e não é repetida automaticamente.

## Campanhas existentes

O histórico e as filas existentes preservam sua configuração. Para habilitar alternativas em uma fila pausada ainda sem tentativas, abra **Revisar pendentes**, selecione a opção dos telefones, confira a prévia e salve a revisão antes de retomar.

Para contatos que já falharam, abra **Reenviar com mensagem corrigida**, clique **Selecionar somente falhas**, confira os contatos e a opção dos telefones. Crie o reenvio pausado e inicie apenas depois da conferência. A tentativa começa pelo telefone original e avança conforme a resposta atual do provedor. Falhas antigas não provam, sozinhas, que o destinatário não possui WhatsApp.

Os detalhes da remessa mostram o telefone atual e o histórico de tentativas, mantendo um resultado por contato. Reenvios são remessas separadas e preservam as estatísticas da original.

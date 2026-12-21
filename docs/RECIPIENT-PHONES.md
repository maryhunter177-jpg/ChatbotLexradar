# Telefones por contato

Ao preparar uma remessa ou reenvio, **Enviar aos 3 telefones cadastrados** cria até três envios independentes por contato, na ordem dos telefones do cadastro. O segundo e o terceiro continuam mesmo quando o primeiro é confirmado. Cada telefone tem seu próprio estado, identificador de mensagem, linha, entrega e conversa. Os intervalos, horários, limites e rodízio continuam valendo para cada envio. Um quarto telefone não é incluído.

Telefones equivalentes com e sem nono dígito são deduplicados. Telefones bloqueados são excluídos, e a permissão do contato é conferida novamente antes de cada envio. Um resultado incerto fica para conferência e não é repetido automaticamente.

No reenvio, a prévia mostra cada telefone que será incluído. Para o mesmo texto, a expansão exclui telefones já confirmados, sem confirmação ou reservados em filas da remessa original e de seus reenvios. A confirmação expira e precisa ser refeita se os destinatários mudarem. Criar um reenvio mantém a nova fila pausada até o início explícito.

Os totais de destinatários e o progresso contam os telefones de destino. Três mensagens para três telefones representam três destinatários; cada uma aparece nos detalhes.

O resumo de Remessas mostra falhas e pendentes em todas as remessas filtradas, incluindo registros fora da página atual. Pendentes inclui mensagens na fila e em processamento.

Ao preparar uma nova remessa ou um reenvio, a opção **Até 3, após rejeição do destinatário** utiliza no máximo três telefones distintos do cadastro. O próximo só é tentado quando o provedor confirma que o telefone atual não foi reconhecido no WhatsApp. O primeiro envio confirmado encerra as tentativas desse contato. Timeout, falha de conexão, credenciais, erro genérico ou limite do provedor não autorizam passar a outro telefone.

Cada tentativa respeita o intervalo da campanha, o rodízio e a janela de envio. Números bloqueados, removidos do cadastro ou já utilizados por outro contato da mesma remessa são excluídos das alternativas. A lista é congelada na preparação e sobrevive ao reinício do bot. Uma tentativa incerta permanece para conferência e não é repetida automaticamente.

## Campanhas existentes

O histórico e as filas existentes preservam sua configuração. Para passar ao envio independente aos três telefones, prepare uma nova remessa ou reenvio. A revisão de pendentes não expande nem reduz uma fila existente silenciosamente. A troca entre primeiro telefone e alternativas após rejeição continua disponível para pendentes sem tentativas.

Para contatos que já falharam, abra **Reenviar com mensagem corrigida**, clique **Selecionar somente falhas**, confira os contatos e a opção dos telefones. Crie o reenvio pausado e inicie apenas depois da conferência. A tentativa começa pelo telefone original e avança conforme a resposta atual do provedor. Falhas antigas não provam, sozinhas, que o destinatário não possui WhatsApp.

No modo após rejeição, os detalhes mostram o telefone atual e o histórico de tentativas, mantendo um resultado por contato. No modo de envio aos três, os detalhes mostram um resultado por telefone. Reenvios são remessas separadas e preservam as estatísticas da original.

## Classificação e respostas

A classificação explícita Quente, Morno ou Frio do cadastro é exibida nos relatórios, inclusive em registros antigos que não congelavam esse campo. Novos envios congelam a classificação; regras configuradas e classificações históricas explícitas têm precedência. O nome do modelo ou o texto da mensagem não atribui temperatura.

Históricos antigos separados apenas pelo nono dígito são lidos juntos na mesma linha, com paginação e arquivos preservados. A sincronização de novos envios reutiliza a conversa equivalente. Apagar essa conversa remove o histórico das duas representações e preserva os recibos estatísticos, sem restaurar mensagens apagadas. Linhas diferentes continuam separadas.

Uma resposta só pode ser mostrada quando recebida pelo provedor e pelo bot. Um total agregado de respostas não comprova que um contato específico respondeu. Recibos estatísticos de históricos apagados também não restauram o conteúdo da conversa.

O painel trabalha com conversas individuais. Novas conexões são criadas com o processamento de grupos desativado e sem solicitar importação histórica completa. Isso também deve ser conferido nas linhas antigas durante uma manutenção de recebimento, preservando suas demais preferências.

Uma conexão marcada como aberta e um envio aceito pelo provedor não comprovam o recebimento. A validação operacional deve confirmar a mensagem na linha destinatária e no histórico do painel. Testes reais entre linhas exigem autorização, usam identificação técnica e não podem disparar campanhas nem repetir automaticamente um envio sem confirmação.

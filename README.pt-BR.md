# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

O Cadence transforma o [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) em um fluxo de engenharia guiado por conversa: digite `/cadence [objetivo]`, alinhe o resultado uma vez e um owner persistente verifica e entrega o resultado.
Um único Engineer normalmente mantém a mesma sessão do Pi nos testes, na implementação, na revisão e nas correções; tarefas independentes podem rodar em paralelo.
No terminal ou na WebUI opcional.

## Como funciona

```mermaid
flowchart TD
    A["/cadence objetivo"] --> B["Ler o projeto diretamente / pesquisa"]
    B --> C["Alinhar escolhas em aberto (se houver)"]
    C --> D["Engineer: implementar, testar, revisar e documentar"]
    D --> E["Owner: verificar testes e portões do repositório"]
    E -->|"feedback limitado a quente"| D
    E -->|"aprovado, worker encerrado, candidato inalterado"| I["Entregar resultado verificado"]
```

```mermaid
flowchart LR
    T["Terminal do Pi"] <-->|"conectar / desconectar"| O[("Owner persistente")]
    W["WebUI<br/>quadro · branches · intervir"] <-->|"conectar / desconectar"| O
    O --> X["Workers em worktrees"] --> Y["Sua branch"]
    O -.-> K["Conhecimento .cadence/"]
```

## Por que o Cadence

|                                      |                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **O trabalho sobrevive à janela**    | Os clientes só conectam e desconectam; o owner continua.                                                                                                                 |
| **Somente leitura antes da entrega** | Investigação direta e escolhas de design opcionais, depois um acordo de execução imutável.                                                                               |
| **Resultados confiáveis**            | Os testes declarados e as verificações do repositório rodam no candidato exato.                                                                                          |
| **Termina sozinho**                  | O Engineer corrige as falhas; o owner verifica o resultado e preserva o trabalho inacabado.                                                                              |
| **Mais rápido por desenho**          | Tarefas independentes rodam lado a lado em worktrees próprios.                                                                                                           |
| **Muitas tarefas, uma pasta**        | Inicie quantas tarefas quiser no mesmo checkout; cada uma pousa na branch de origem fazendo backup privado e transportando com segurança suas alterações não commitadas. |
| **O conhecimento se acumula**        | A tabela de rotas orienta a consulta e as alterações na documentação são verificadas no candidato final.                                                                 |
| **WebUI que mostra e conduz**        | Quadro de tarefas, revisões, branches, raciocínio; intervir ou enfileirar mensagem durante a resposta.                                                                   |
| **Um só histórico**                  | As conversas do navegador são as sessões do Pi do projeto; continue em qualquer lugar.                                                                                   |

> O Cadence é um assistente confiável, **não um sandbox**: seus agentes usam ferramentas do host no checkout ou worktree aprovado.
> Use em código que você possa revisar e recuperar.

## Instalação

Requer Node `>=22.19.0` e o Pi com login em um provedor de modelos; o Cadence reutiliza o login do Pi.

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # WebUI e serviço de inicialização opcionais
```

`cadence server install` mostra um link privado (`http://127.0.0.1:17423/?token=…`).
O token dá acesso ao seu workspace: mantenha o link privado.

## Uso

### Navegador

1. Abra o link exibido uma vez (`cadence token-link --reveal` mostra de novo).
2. Escolha uma pasta de trabalho na tela de boas-vindas.
   Troque de pasta pela caixa de mensagem no desktop ou pelo menu do título no celular.
3. Envie `/cadence [objetivo]`, responda às escolhas de design se houver e acompanhe o cartão de fluxo ao vivo e o dock **Subagents**.
   Imagens por colar ou arrastar ([detalhes](docs/conversation-mode.md#images-in-the-webui)).

### Terminal

Digite `/cadence <objetivo>` uma vez na conversa do Pi de um projeto confiável; o modo continua ativo após concluir.
`exit cadence` ou `退出 Cadence` sai sem cancelar o trabalho aceito.
`/cadence-history [run-id]` é somente leitura.
Não há limite de tarefas ou de workers para configurar: trabalhos independentes avançam lado a lado, e as verificações de shell aguardam até a máquina comportá-las.
Detalhes: [modo conversa](docs/conversation-mode.md), [histórico](docs/history.md).

```sh
cadence project open /absolute/project   # um owner, porta e histórico por projeto
```

## Gerenciar o serviço

```sh
cadence server status
cadence server restart     # após atualizar ou alterar .env / models.json
cadence server upgrade     # baixar, instalar, reiniciar; volta atrás se a nova versão falhar
cadence server stop
cadence server uninstall   # antes de npm uninstall -g
cadence status --verbose   # detalhes e recuperações recentes, somente leitura
```

Falha ou queda de energia não exige limpeza: a próxima inicialização se recupera automaticamente.
Se o Cadence precisar da sua permissão, pergunta na própria operação em andamento.
Veja [gerenciamento do serviço](docs/service-management.md) e [acesso remoto](docs/remote-access.md).

## Desenvolvimento

O Pi também carrega um checkout local ou tarball empacotado: adicione o caminho absoluto ou relativo a `packages` do Pi, ou teste `pi -e ./cadence`.
O Cadence requer o Pi 1.11.0 ou um host 1.x compatível; pins de desenvolvimento e runtimes testados não são promessas de compatibilidade universal.

```sh
bun install
bun run build
bun run verify
```

Guias por área em [.cadence/project.md](.cadence/project.md) e [AGENTS.md](AGENTS.md). `verify` é o único portão rápido; exige um build oficial do Node e um diretório temporário privado ([verificação](.cadence/knowledge/verification-and-builds.md)).

## Licença

MIT.
Adaptações, fontes e componentes de terceiros incluídos mantêm suas licenças: [reutilização e distribuição](docs/reuse-and-distribution.md), [avisos de terceiros](THIRD_PARTY_NOTICES.md).

# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

Cadence macht [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) zu einem gesprächsgesteuerten Engineering-Workflow: `/cadence [Ziel]` eingeben, das Ergebnis einmal abstimmen, und ein dauerhafter Owner prüft und liefert das Ergebnis aus.
Ein Engineer behält normalerweise dieselbe Pi-Sitzung für Tests, Implementierung, Review und Korrekturen; unabhängige Aufgaben können parallel laufen.
Im Terminal oder in der optionalen WebUI.

## So funktioniert es

```mermaid
flowchart TD
    A["/cadence Ziel"] --> B["Projekt direkt lesen / Recherche"]
    B --> C["Offene Entscheidungen abstimmen (falls nötig)"]
    C --> D["Engineer: implementieren, testen, prüfen & dokumentieren"]
    D --> E["Owner: Tests und Repository-Gates verifizieren"]
    E -->|"begrenztes Warm-Feedback"| D
    E -->|"bestanden, Worker beendet, Kandidat unverändert"| I["Verifiziertes Ergebnis ausliefern"]
```

```mermaid
flowchart LR
    T["Pi-Terminal"] <-->|"verbinden / trennen"| O[("Dauerhafter Owner")]
    W["WebUI<br/>Board · Branches · Eingreifen"] <-->|"verbinden / trennen"| O
    O --> X["Worker in Worktrees"] --> Y["Dein Branch"]
    O -.-> K[".cadence/ Wissen"]
```

## Warum Cadence

|                                         |                                                                                                                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Arbeit überlebt das Fenster**         | Clients verbinden und trennen sich nur; der Owner läuft weiter.                                                                                            |
| **Vor der Auslieferung nur lesend**     | Direkte Untersuchung und optionale Design-Entscheidungen, dann eine unveränderliche Ausführungsvereinbarung.                                               |
| **Verlässliche Ergebnisse**             | Deklarierte Tests und Repository-Gates laufen auf dem exakten Kandidaten.                                                                                  |
| **Schließt selbst ab**                  | Der Engineer behebt Fehlschläge; der Owner verifiziert das Ergebnis und erhält unfertige Arbeit.                                                           |
| **Schneller durch Aufbau**              | Unabhängige Aufgaben laufen nebeneinander in eigenen Worktrees.                                                                                            |
| **Viele Aufgaben, ein Ordner**          | Starte beliebig viele Aufgaben im selben Checkout; jede landet auf ihrem Ausgangsbranch und sichert sowie übernimmt deine uncommitteten Änderungen sicher. |
| **Wissen wächst mit**                   | Die Routentabelle führt zum Projektwissen. Dokumentationsänderungen werden am finalen Kandidaten geprüft.                                                  |
| **WebUI zum Sehen und Steuern**         | Aufgaben-Board, Revisionen, Branches, Denken; mitten in der Antwort eingreifen oder einreihen.                                                             |
| **Ein Verlauf**                         | Browser-Gespräche sind die Pi-Sitzungen des Projekts; an beiden Orten fortsetzbar.                                                                         |

> Cadence ist ein vertrauenswürdiger Assistent, **keine Sandbox**: Die Agenten nutzen Host-Werkzeuge im freigegebenen Checkout oder Worktree.
> Nur für Code verwenden, den du prüfen und wiederherstellen kannst.

## Installation

Benötigt Node `>=22.19.0` und Pi mit Login bei einem Modellanbieter; Cadence nutzt den Pi-Login.

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # optionale WebUI und Boot-Dienst
```

`cadence server install` gibt einen privaten Link aus (`http://127.0.0.1:17423/?token=…`).
Das Token gewährt Zugriff auf deinen Arbeitsbereich: Link nicht weitergeben.

## Verwendung

### Browser

1. Den ausgegebenen Link einmal öffnen (`cadence token-link --reveal` zeigt ihn erneut).
2. Einen Arbeitsordner auf dem Startbildschirm wählen.
   Ordner lassen sich am Desktop über das Eingabefeld oder mobil über das Titelmenü wechseln.
3. `/cadence [Ziel]` senden, eventuelle Rückfragen klären und die Live-Workflow-Karte sowie das **Subagents**-Dock verfolgen.
   Bilder per Einfügen oder Ziehen ([Details](docs/conversation-mode.md#images-in-the-webui)).

### Terminal

`/cadence <Ziel>` einmal im Pi-Gespräch eines vertrauten Projekts eingeben; der Modus bleibt nach Abschluss aktiv.
`exit cadence` oder `退出 Cadence` beendet ihn, ohne angenommene Arbeit abzubrechen.
`/cadence-history [run-id]` ist nur lesend.
Es gibt kein Aufgaben- oder Worker-Limit einzustellen: Unabhängige Arbeit läuft nebeneinander, und Shell-Prüfungen warten, bis der Rechner sie verkraftet.
Details: [Konversationsmodus](docs/conversation-mode.md), [Verlauf](docs/history.md).

```sh
cadence project open /absolute/project   # ein Owner, Port und Verlauf pro Projekt
```

## Dienst verwalten

```sh
cadence server status
cadence server restart     # nach Upgrade oder Änderung an .env / models.json
cadence server upgrade     # laden, installieren, neu starten; Rückfall, falls die neue Version nicht startet
cadence server stop
cadence server uninstall   # vor npm uninstall -g
cadence status --verbose   # Details und letzte Wiederherstellungen (nur lesen)
```

Nach Absturz oder Stromausfall ist keine Bereinigung nötig: Der nächste Start stellt den Zustand automatisch wieder her.
Nur wenn eine Bestätigung erforderlich ist, fragt Cadence direkt im laufenden Befehl nach.
Siehe [Dienstverwaltung](docs/service-management.md) und [Fernzugriff](docs/remote-access.md).

## Entwicklung

Pi kann auch einen lokalen Checkout oder ein gepacktes Tarball laden: absoluten oder relativen Pfad zu `packages` in Pi hinzufügen oder `pi -e ./cadence` probieren.
Cadence benötigt Pi 1.11.0 oder einen kompatiblen 1.x-Host; Entwicklungs-Pins und getestete Laufzeiten sind keine allgemeinen Kompatibilitätszusagen.

```sh
bun install
bun run build
bun run verify
```

Hinweise nach Bereich: [.cadence/project.md](.cadence/project.md) und [AGENTS.md](AGENTS.md). `verify` ist das einzige schnelle Gate; es braucht einen offiziellen Node-Build und ein privates temporäres Verzeichnis ([Verifikation](.cadence/knowledge/verification-and-builds.md)).

## Lizenz

MIT.
Gebündelte Anpassungen, Schriften und Fremdkomponenten behalten ihre Lizenzen: [Wiederverwendung und Verteilung](docs/reuse-and-distribution.md), [Drittanbieterhinweise](THIRD_PARTY_NOTICES.md).

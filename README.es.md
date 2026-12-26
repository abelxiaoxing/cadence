# Cadence

[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Deutsch](README.de.md) · [Français](README.fr.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md)

Cadence convierte [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) en un flujo de ingeniería guiado por conversación: escribe `/cadence [objetivo]`, acuerda el resultado una vez y un owner persistente verifica y entrega el resultado.
Un Engineer suele mantener la misma sesión de Pi durante pruebas, implementación, revisión y correcciones; las tareas independientes pueden ejecutarse en paralelo.
Desde el terminal o la WebUI opcional.

## Cómo funciona

```mermaid
flowchart TD
    A["/cadence objetivo"] --> B["Leer el proyecto / investigación de solo lectura"]
    B --> C["Alinear decisiones abiertas (si las hay)"]
    C --> D["Engineer: implementar, probar, revisar y documentar"]
    D --> E["Owner: verificar pruebas y puertas del repositorio"]
    E -->|"retroalimentación acotada"| D
    E -->|"aprobado, worker cerrado, candidato sin cambios"| I["Entregar resultado verificado"]
```

```mermaid
flowchart LR
    T["Terminal de Pi"] <-->|"conectar / desconectar"| O[("Owner persistente")]
    W["WebUI<br/>tablero · ramas · intervenir"] <-->|"conectar / desconectar"| O
    O --> X["Workers en worktrees"] --> Y["Tu rama"]
    O -.-> K["Conocimiento .cadence/"]
```

## Por qué Cadence

|                                       |                                                                                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **El trabajo sobrevive a la ventana** | Los clientes solo se conectan y desconectan; el owner sigue.                                                                                                    |
| **Solo lectura antes de entregar**    | Investigación directa y decisiones de diseño opcionales, luego un acuerdo de ejecución inmutable.                                                               |
| **Resultados fiables**                | Las pruebas declaradas y los controles del repositorio se ejecutan sobre el candidato exacto.                                                                   |
| **Termina solo**                      | El Engineer corrige los fallos; el owner verifica el resultado y conserva el trabajo inacabado.                                                                 |
| **Más rápido por diseño**             | Las tareas independientes corren en paralelo en sus propios worktrees.                                                                                          |
| **Muchas tareas, una carpeta**        | Inicia tantas tareas como quieras en el mismo checkout; cada una llega a su rama de origen respaldando y trasladando de forma segura tus cambios sin confirmar. |
| **El conocimiento se acumula**        | La tabla de rutas guía la consulta y los cambios de documentación se verifican en el candidato final.                                                           |
| **WebUI que muestra y dirige**        | Tablero de tareas, revisiones, ramas, razonamiento; intervenir o encolar un mensaje en plena respuesta.                                                         |
| **Un solo historial**                 | Las conversaciones del navegador son las sesiones de Pi del proyecto; continúa en cualquiera.                                                                   |

> Cadence es un asistente de confianza, **no un sandbox**: sus agentes usan herramientas del host en el checkout o worktree aprobado.
> Úsalo con código que puedas revisar y recuperar.

## Instalación

Requiere Node `>=22.19.0` y Pi con sesión iniciada en un proveedor de modelos; Cadence reutiliza el inicio de sesión de Pi.

```sh
npm install -g @abelxiaoxing/cadence
pi install "$(npm root -g)/@abelxiaoxing/cadence"
cadence server install   # WebUI y servicio de arranque opcionales
```

`cadence server install` muestra un enlace privado (`http://127.0.0.1:17423/?token=…`).
El token da acceso a tu espacio de trabajo: mantén el enlace privado.

## Uso

### Navegador

1. Abre una vez el enlace mostrado (`cadence token-link --reveal` lo vuelve a mostrar).
2. Elige una carpeta de trabajo en la pantalla de bienvenida.
   Cambia de carpeta desde el cuadro de mensaje en escritorio o desde el menú del título en móvil.
3. Envía `/cadence [objetivo]`, responde a las decisiones de diseño si las hay y sigue la tarjeta de flujo en vivo y el dock **Subagents**.
   Imágenes pegadas o arrastradas ([detalles](docs/conversation-mode.md#images-in-the-webui)).

### Terminal

Escribe `/cadence <objetivo>` una vez en la conversación de Pi de un proyecto de confianza; el modo sigue activo al terminar.
`exit cadence` o `退出 Cadence` lo cierra sin cancelar el trabajo aceptado.
`/cadence-history [run-id]` es de solo lectura.
No hay límite de tareas ni de workers que configurar: el trabajo independiente avanza en paralelo y las comprobaciones de shell esperan a que la máquina pueda asumirlas.
Detalles: [modo conversación](docs/conversation-mode.md), [historial](docs/history.md).

```sh
cadence project open /absolute/project   # un owner, puerto e historial por proyecto
```

## Gestionar el servicio

```sh
cadence server status
cadence server restart     # tras actualizar o cambiar .env / models.json
cadence server upgrade     # descargar, instalar, reiniciar; vuelve atrás si la nueva versión falla
cadence server stop
cadence server uninstall   # antes de npm uninstall -g
cadence status --verbose   # detalles y recuperaciones recientes, solo lectura
```

Un fallo o apagón no exige limpieza: el siguiente arranque se recupera automáticamente.
Si Cadence necesita tu permiso, pregunta dentro de la misma operación.
Consulta [gestión del servicio](docs/service-management.md) y [acceso remoto](docs/remote-access.md).

## Desarrollo

Pi también puede cargar un checkout local o un tarball empaquetado: añade su ruta absoluta o relativa a `packages` de Pi, o prueba `pi -e ./cadence`.
Cadence requiere Pi 1.11.0 o un host 1.x compatible; los pines de desarrollo y los runtimes probados no son promesas de compatibilidad universal.

```sh
bun install
bun run build
bun run verify
```

Guías por área en [.cadence/project.md](.cadence/project.md) y [AGENTS.md](AGENTS.md). `verify` es la única puerta rápida; requiere un build oficial de Node y un directorio temporal privado ([verificación](.cadence/knowledge/verification-and-builds.md)).

## Licencia

MIT.
Las adaptaciones, fuentes y componentes de terceros incluidos conservan sus licencias: [reutilización y distribución](docs/reuse-and-distribution.md), [avisos de terceros](THIRD_PARTY_NOTICES.md).

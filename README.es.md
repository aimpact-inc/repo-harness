<div align="center">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/desktop/assets/logos/repo-harness-carrot-mark.svg" alt="Logotipo de zanahoria de Repo Harness" width="96">

# Repo Harness

### El harness que crece

[![Latest release](https://img.shields.io/github/v/release/aimpact-inc/repo-harness)](https://github.com/aimpact-inc/repo-harness/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-2D5BB8.svg)](#inicio-rápido)
[![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Pi-6b4fbb.svg)](#agentes-compatibles)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [Français](README.fr.md) | [Español](README.es.md) | [Türkçe](README.tr.md)

[Por qué mejora con cada uso](#por-qué-mejora-con-cada-uso) · [Inicio rápido](#inicio-rápido) · [Dónde encontrarlo en la aplicación](#dónde-encontrarlo-en-la-aplicación) · [Cómo se completa un cambio](#cómo-se-completa-un-cambio) · [Agentes compatibles](#agentes-compatibles)

</div>

---

<a href="https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4"><img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/0-intro.en.webp" alt="Vídeo de presentación de 46 segundos, en inglés: se planta una idea en bruto, los usuarios dicen qué es lo correcto, los agentes cortan las raíces sin salida y la zanahoria crece en cada vuelta" width="100%"></a>

<div align="center">

[Ver con sonido (en inglés, 46 segundos)](https://github.com/aimpact-inc/repo-harness/blob/main/docs/images/readme/intro.en.mp4)

</div>

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/1-cover.es.svg" alt="De una idea en bruto al producto que la gente necesita: bajo tierra, un garabato pasa a ser un boceto y luego una gran zanahoria que gusta a los usuarios" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/2-bring-the-idea.es.svg" alt="Tú solo trae la idea. Sin escribir requisitos, los agentes te entienden igual: se planta una semilla y tres agentes imaginan la misma zanahoria" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/3-users-show-you.es.svg" alt="Tus usuarios te guían. Trae lo que dicen y el producto crece hacia ahí: las hojas se inclinan hacia los usuarios, que están al sol" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/4-trial-and-error.es.svg" alt="Los agentes prueban por ti. Tú miras una imagen, ellos leen el millón de tokens: bajo tierra, los agentes cortan las raíces que no llevan a nada" width="100%">

<img src="https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/docs/images/readme/5-better-with-use.es.svg" alt="Mejor con cada uso. Con raíces profundas, crece bien: con cada opinión, la raíz baja más y las hojas se llenan" width="100%">

## Por qué mejora con cada uso

- **Dilo una sola vez.** Lo que quieres y lo que corriges queda en la pizarra. Los agentes la leen antes de empezar.
- **No pagues dos veces por el mismo callejón sin salida.** Las ideas que se sostienen quedan en el árbol de funciones. Las descartadas conservan su motivo.
- **Entiende el proyecto sin leer el código.** El mapa de arquitectura muestra cómo es el código ahora, a ti y a los agentes.
- **Empieza sin pelearte con la configuración.** Un comando instala la aplicación y la conecta con los agentes que ya usas.
- **Decide solo lo importante.** El rumbo, el merge y la publicación son tuyos, y cada decisión llega con sus opciones y pruebas.
- **En desarrollo: Night Shift.** El trabajo acordado avanza mientras descansas.

## Inicio rápido

### 1. Instalar la aplicación

Necesitas Git y al menos un [agente compatible](#agentes-compatibles), instalado y con la sesión iniciada.

```bash
# macOS y Linux
curl -fsSL https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.sh | sh
```

```powershell
# Windows (PowerShell). Instala antes Git for Windows.
irm https://raw.githubusercontent.com/aimpact-inc/repo-harness/main/install.ps1 | iex
```

El instalador comprueba la descarga, instala la aplicación y la conecta con tus agentes. También añade el comando `rh` y, si falta, el servicio de terminales de [Herdr](https://herdr.dev/) donde se ejecutan los agentes. Si muestra una instrucción sobre el `PATH`, síguela. Codex solo ejecuta los hooks nuevos cuando los apruebas con `/hooks`.

> En macOS usa este comando y no una descarga del navegador. La aplicación aún no está notarizada por Apple, así que macOS bloquea la descarga del navegador.

### 2. Abrir tu primer proyecto

La aplicación está en inglés y en chino. Los botones de abajo llevan su nombre en inglés.

1. Abre **Repo Harness**. Elige **Open repository** para un proyecto que ya tienes, o **New project** para empezar de cero.
2. Si la carpeta es nueva para Repo Harness, pulsa **Set up and open**. Añade una carpeta `.ai` y unas líneas en `.gitignore`. Tu código no cambia.
3. Elige el agente y el modelo de tu PM. La aplicación muestra los que encuentra en tu ordenador.
4. Elige quién escribe y quién revisa el código, o pulsa **Keep current preferences**.
5. Pulsa **Start project introduction**. Lee el mensaje preparado, cámbialo si quieres y envíalo.

El PM lee el proyecto, te cuenta lo que ya existe y solo pregunta lo que necesita que decidas.

Puedes empezar solo con tu ordenador. La pizarra, las issues y las pull requests necesitan un repositorio de GitHub. Cuando las quieras, inicia sesión en GitHub desde **Tools**.

### Actualizar o quitar

Para actualizar, ejecuta otra vez el instalador: la aplicación no se actualiza sola. Para quitar lo que Repo Harness añadió a tus agentes, compruébalo con `rh uninstall --dry-run` y ejecuta `rh uninstall`. Una instalación anterior a 0.46.0 se hace de nuevo, no se actualiza. Los archivos de tus proyectos se quedan. Los detalles están en la [guía de uso](docs/usage.md#update-and-remove) (en inglés).

## Dónde encontrarlo en la aplicación

| Quieres | Abre |
| --- | --- |
| Ver el objetivo y lo decidido, y corregirlo con una frase | **Whiteboard** |
| Ver qué hace el producto por sus usuarios y cómo va cada función | **Whiteboard** y luego **feature tree** |
| Saber qué te espera en todos los proyectos | **Home** |
| Hablar con el PM de un proyecto y seguir a sus agentes | El proyecto en la barra lateral |
| Ver por dónde va el trabajo | **Progress** |
| Ver cómo está hecho el código y qué toca un cambio | **Architecture** |
| Leer lo que hicieron los agentes y lo que se decidió | **Conversation** y **Docs** |
| Elegir agentes y modelos, ver la cuota que queda, reparar la configuración | **Environment** y **Tools** |

Cambia de **Bot** a **Code** para trabajar en las terminales de tus agentes. Lo que la aplicación no puede leer aparece como desconocido, nunca como cero ni como terminado.

## Cómo se completa un cambio

1. El PM escribe una issue de GitHub con el objetivo, los límites y cuándo se da por terminada.
2. Un agente la toma. Trabaja en su propia rama y en su propia copia del repositorio, así que varios agentes avanzan a la vez. Al acabar abre una pull request.
3. Cuando el riesgo lo pide, revisa otro agente. El que escribió el código nunca lo revisa.
4. El PM recomienda qué hacer, y tú haces el merge o la devuelves.

Las publicaciones, los despliegues a producción, las contraseñas y las claves siguen en tus manos. Los agentes se ejecutan en tu ordenador, con las suscripciones que ya tienes. Repo Harness no tiene un servicio alojado propio.

## Agentes compatibles

| Agente | Escribe código | Revisa | Conexión |
| --- | --- | --- | --- |
| **Claude Code** | Sí | Sí | Hooks y skills de usuario |
| **Codex** | Sí | Sí | Hooks y skills de usuario. Aprueba los hooks con `/hooks` |
| **Antigravity** | Sí | De reserva | Hooks y skills de usuario, después de `rh install --target antigravity` |
| **Pi** | Sí | Sí | El paquete de Repo Harness para Pi |

La aplicación muestra los agentes y modelos que encuentra y que pueden ser PM. Cada agente conserva sus permisos y su sesión. Repo Harness no los cambia.

La aplicación funciona en macOS (Apple silicon e Intel), Windows (x64) y Linux (x64). En Linux arm64 hay [solo línea de comandos](docs/usage.md#install-in-depth).

## Más información

Estas páginas están en inglés.

- Línea de comandos, hooks y sesiones en la nube: [README.md](README.md#under-the-app)
- Instalación en detalle y comandos: [guía de uso](docs/usage.md)
- Colaborar: [Contributing](README.md#contributing)
- Historial de versiones: [`docs/CHANGELOG.md`](docs/CHANGELOG.md)

## Licencia

MIT. Consulta [`LICENSE`](LICENSE).

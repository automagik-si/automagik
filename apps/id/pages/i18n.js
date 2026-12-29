/* Automagik ID: the pages' words in Portuguese (Brazil) and Spanish (Latin America). English is
   the source: a phrase is its own key, and a phrase with no translation shows in English. The
   Worker picks the language and writes it on <html lang>; this script puts the page's own text
   in it before anything is shown, and gives the page scripts `t`. Same origin, nothing stored.
   A `{name}` is filled in by the caller. `##` starts a note that tells two uses of one English
   phrase apart; it is never shown. Never add what is signed, compared or sent to a service. */
window.idWords = (() => {
  'use strict';

  const LOCALES = ['en', 'pt-BR', 'es'];
  // 'English': ['Português do Brasil', 'Español latinoamericano']
  const PHRASES = {
    // Every page
    'One moment…': ['Um momento…', 'Un momento…'],
    'Try again': ['Tentar de novo', 'Intentar de nuevo'],
    'Cancel': ['Cancelar', 'Cancelar'],
    'Continue': ['Continuar', 'Continuar'],
    'Allow': ['Permitir', 'Permitir'],
    'Sign in': ['Entrar', 'Iniciar sesión'],
    'Sign out': ['Sair', 'Cerrar sesión'],
    'Add a backup passkey': ['Adicionar chave de acesso reserva', 'Agregar llave de acceso de respaldo'],
    'Continue with Google': ['Continuar com o Google', 'Continuar con Google'],
    'Use WhatsApp': ['Usar o WhatsApp', 'Usar WhatsApp'],
    'Use a passkey': ['Usar chave de acesso', 'Usar una llave de acceso'],

    // Titles of the browser tab
    'Sign in · Automagik ID': ['Entrar · Automagik ID', 'Iniciar sesión · Automagik ID'],
    'Allow access · Automagik ID': ['Permitir acesso · Automagik ID', 'Permitir acceso · Automagik ID'],
    'Connect a device · Automagik ID': ['Conectar um dispositivo · Automagik ID', 'Conectar un dispositivo · Automagik ID'],
    'Signed in · Automagik ID': ['Você entrou · Automagik ID', 'Sesión iniciada · Automagik ID'],
    'Account · Automagik ID': ['Conta · Automagik ID', 'Cuenta · Automagik ID'],

    // Headings; some are followed by an app's name
    'Sign in to': ['Entrar em', 'Iniciar sesión en'],
    'Create your account for': ['Crie sua conta para', 'Crea tu cuenta para'],
    'Continue to': ['Continuar em', 'Continuar en'],
    'You’re signed in': ['Você entrou', 'Iniciaste sesión'],
    'You’re signed in to': ['Você entrou em', 'Iniciaste sesión en'],
    'Recover your account': ['Recupere sua conta', 'Recupera tu cuenta'],
    'Allow access': ['Permitir acesso', 'Permitir acceso'],
    // Followed by the app's name and a question mark.
    'Allow##ask': ['Permitir', '¿Permitir'],
    'Not allowed': ['Não permitido', 'No permitido'],
    'Sign in again': ['Entre de novo', 'Inicia sesión de nuevo'],
    'Connect a device': ['Conectar um dispositivo', 'Conectar un dispositivo'],
    'Cancelled': ['Cancelado', 'Cancelado'],
    'Allowed': ['Permitido', 'Permitido'],

    // Sign in: the page
    'Save a new passkey': ['Salvar uma nova chave de acesso', 'Guardar una nueva llave de acceso'],
    'Continue with a passkey': ['Entrar com chave de acesso', 'Entrar con llave de acceso'],
    'New here?': ['Primeira vez?', '¿Primera vez?'],
    'Create a passkey': ['Criar chave de acesso', 'Crear llave de acceso'],
    'or': ['ou', 'o'],
    'Can’t find your passkey?': ['Não encontra sua chave de acesso?', '¿No encuentras tu llave de acceso?'],
    'Try the device, browser profile or password manager where you made it.': [
      'Tente no dispositivo, perfil do navegador ou gerenciador de senhas em que você a criou.',
      'Prueba en el dispositivo, perfil del navegador o administrador de contraseñas donde la creaste.'],
    'Made it on your phone? In the browser’s prompt, choose to use a phone or tablet and scan the code.': [
      'Criou no celular? Na janela do navegador, escolha usar um celular ou tablet e escaneie o código.',
      '¿La creaste en tu teléfono? En la ventana del navegador, elige usar un teléfono o tableta y escanea el código.'],
    'Still stuck? Ask the person who invited you, or Automagik support, for a one-time recovery link.': [
      'Ainda não deu? Peça um link de recuperação de uso único a quem convidou você ou ao suporte da Automagik.',
      '¿Sigues sin poder entrar? Pide un enlace de recuperación de un solo uso a quien te invitó o al soporte de Automagik.'],
    'Use another account': ['Usar outra conta', 'Usar otra cuenta'],
    'Your message, ready to send': ['Sua mensagem, pronta para enviar', 'Tu mensaje, listo para enviar'],
    'Press send. Nothing is sent for you.': ['Toque em enviar. Nada é enviado sem você.', 'Toca enviar. Nada se envía sin ti.'],
    'Come back here. This page signs you in.': ['Volte aqui. Esta página faz sua entrada.', 'Vuelve aquí. Esta página inicia tu sesión.'],
    'Open WhatsApp': ['Abrir o WhatsApp', 'Abrir WhatsApp'],
    'QR code: opens WhatsApp on your phone with the message ready': [
      'Código QR: abre o WhatsApp no seu celular com a mensagem pronta', 'Código QR: abre WhatsApp en tu teléfono con el mensaje listo'],
    'Taking you back…': ['Levando você de volta…', 'Llevándote de vuelta…'],
    'You can close this page.': ['Você pode fechar esta página.', 'Puedes cerrar esta página.'],

    // Sign in: what the host says
    'A passkey is your fingerprint, face or screen lock. No password.': [
      'A chave de acesso é sua digital, seu rosto ou o bloqueio de tela. Sem senha.',
      'La llave de acceso es tu huella, tu rostro o el bloqueo de pantalla. Sin contraseña.'],
    'Follow the prompt on your device.': ['Siga as instruções no seu dispositivo.', 'Sigue las indicaciones en tu dispositivo.'],
    'Follow the prompt to save your passkey.': ['Siga as instruções para salvar sua chave de acesso.', 'Sigue las indicaciones para guardar tu llave de acceso.'],
    'Waiting for your passkey…': ['Aguardando sua chave de acesso…', 'Esperando tu llave de acceso…'],
    'Checking…': ['Verificando…', 'Verificando…'],
    'Cancelled. Try again whenever you’re ready.': ['Cancelado. Tente de novo quando quiser.', 'Cancelado. Intenta de nuevo cuando quieras.'],
    'That passkey didn’t work here. Try again, or create a new one.': [
      'Essa chave de acesso não funcionou aqui. Tente de novo ou crie outra.',
      'Esa llave de acceso no funcionó aquí. Intenta de nuevo o crea otra.'],
    'The passkey wasn’t saved. Try again.': ['A chave de acesso não foi salva. Tente de novo.', 'La llave de acceso no se guardó. Intenta de nuevo.'],
    'This device already has your passkey. Use it to continue.': [
      'Este dispositivo já tem sua chave de acesso. Use-a para continuar.',
      'Este dispositivo ya tiene tu llave de acceso. Úsala para continuar.'],
    'This device can’t make a passkey here. Try another one.': [
      'Este dispositivo não consegue criar uma chave de acesso aqui. Tente em outro.',
      'Este dispositivo no puede crear una llave de acceso aquí. Prueba con otro.'],
    'This browser can’t use passkeys.': ['Este navegador não aceita chaves de acesso.', 'Este navegador no admite llaves de acceso.'],
    'Open this page in an up-to-date Safari, Chrome, Edge or Firefox.': [
      'Abra esta página em uma versão atual do Safari, Chrome, Edge ou Firefox.',
      'Abre esta página en una versión actual de Safari, Chrome, Edge o Firefox.'],
    'This browser can’t use passkeys. Use WhatsApp.': [
      'Este navegador não aceita chaves de acesso. Use o WhatsApp.', 'Este navegador no admite llaves de acceso. Usa WhatsApp.'],
    'New accounts need an invitation. Open the link from yours.': [
      'Contas novas precisam de convite. Abra o link do seu.', 'Las cuentas nuevas necesitan invitación. Abre el enlace de la tuya.'],
    'That invitation isn’t valid or has run out. Ask for a new one.': [
      'Esse convite não é válido ou expirou. Peça outro.', 'Esa invitación no es válida o ya venció. Pide otra.'],
    'That invitation was already used. Sign in instead.': [
      'Esse convite já foi usado. Entre na sua conta.', 'Esa invitación ya se usó. Inicia sesión.'],
    'Save a new passkey. This signs your account out on all devices.': [
      'Salve uma nova chave de acesso. Sua conta sai de todos os dispositivos.',
      'Guarda una nueva llave de acceso. Tu sesión se cerrará en todos los dispositivos.'],
    'This recovery link isn’t valid or has expired.': ['Este link de recuperação não é válido ou expirou.', 'Este enlace de recuperación no es válido o ya venció.'],
    'This recovery link was already used.': ['Este link de recuperação já foi usado.', 'Este enlace de recuperación ya se usó.'],
    'Ask Automagik support for a new recovery link if you still can’t sign in.': [
      'Se ainda não conseguir entrar, peça um novo link de recuperação ao suporte da Automagik.',
      'Si aún no puedes iniciar sesión, pide un nuevo enlace de recuperación al soporte de Automagik.'],
    'New passkey saved. Use it to sign in again.': [
      'Nova chave de acesso salva. Use-a para entrar de novo.', 'Nueva llave de acceso guardada. Úsala para iniciar sesión de nuevo.'],
    'This number has no account yet. New accounts need an invitation.': [
      'Este número ainda não tem conta. Contas novas precisam de convite.',
      'Este número aún no tiene cuenta. Las cuentas nuevas necesitan invitación.'],
    'Passkey saved. You’re in!': ['Chave de acesso salva. Você entrou!', 'Llave de acceso guardada. ¡Ya entraste!'],
    'You’re in!': ['Você entrou!', '¡Ya entraste!'],
    'You’re already signed in on this browser.': ['Você já entrou neste navegador.', 'Ya iniciaste sesión en este navegador.'],
    'Please sign in again.': ['Entre de novo, por favor.', 'Inicia sesión de nuevo, por favor.'],
    'Signed out.': ['Você saiu.', 'Cerraste sesión.'],
    'Signing out…': ['Saindo…', 'Cerrando sesión…'],
    'Taking you back to {name}…': ['Levando você de volta para {name}…', 'Llevándote de vuelta a {name}…'],
    'All set. You can go back to {name}.': ['Tudo certo. Você pode voltar para {name}.', 'Todo listo. Puedes volver a {name}.'],
    'Start again': ['Começar de novo', 'Empezar de nuevo'],
    'Getting your message ready…': ['Preparando sua mensagem…', 'Preparando tu mensaje…'],
    'Starting…': ['Iniciando…', 'Iniciando…'],
    'Open WhatsApp and press send. I’ll wait right here.': [
      'Abra o WhatsApp e toque em enviar. Eu espero aqui.', 'Abre WhatsApp y toca enviar. Te espero aquí.'],
    'Scan the code with your phone, then press send in WhatsApp. I’ll wait right here.': [
      'Escaneie o código com o celular e toque em enviar no WhatsApp. Eu espero aqui.',
      'Escanea el código con tu teléfono y toca enviar en WhatsApp. Te espero aquí.'],
    'Open WhatsApp with the button below.': ['Abra o WhatsApp pelo botão abaixo.', 'Abre WhatsApp con el botón de abajo.'],
    'Scan the code with your phone’s camera.': ['Escaneie o código com a câmera do celular.', 'Escanea el código con la cámara de tu teléfono.'],
    'Open WhatsApp on this computer': ['Abrir o WhatsApp neste computador', 'Abrir WhatsApp en esta computadora'],
    'Waiting for your message · {time}': ['Aguardando sua mensagem · {time}', 'Esperando tu mensaje · {time}'],
    'Waiting for your message…': ['Aguardando sua mensagem…', 'Esperando tu mensaje…'],
    'Checking a little slower for a moment.': ['Vou verificar mais devagar por um instante.', 'Voy a revisar más despacio por un momento.'],
    'That code ran out. Start again for a new one.': ['Esse código expirou. Comece de novo para receber outro.', 'Ese código venció. Empieza de nuevo para recibir otro.'],
    'Too many tries. Take a short break.': ['Muitas tentativas. Faça uma pausa curta.', 'Demasiados intentos. Haz una pausa corta.'],
    'Try again in {seconds} s': ['Tente de novo em {seconds} s', 'Intenta de nuevo en {seconds} s'],
    'Can’t reach Automagik. Check your connection.': ['Não foi possível conectar à Automagik. Verifique sua conexão.', 'No se puede conectar con Automagik. Revisa tu conexión.'],
    'Something went wrong on our side.': ['Algo deu errado do nosso lado.', 'Algo salió mal de nuestro lado.'],
    'This link has expired': ['Este link expirou', 'Este enlace venció'],
    'Let’s start over.': ['Vamos começar de novo.', 'Empecemos de nuevo.'],
    'Go back to the app you came from and start again.': ['Volte ao app de onde você veio e comece de novo.', 'Vuelve a la app de donde viniste y empieza de nuevo.'],
    'I have a passkey': ['Já tenho chave de acesso', 'Ya tengo una llave de acceso'],
    'Choose a Google account that is new to Automagik ID.': [
      'Escolha uma conta Google que ainda não esteja no Automagik ID.', 'Elige una cuenta de Google que aún no esté en Automagik ID.'],
    'Could not sign in with Google. Try again.': ['Não foi possível entrar com o Google. Tente de novo.', 'No se pudo iniciar sesión con Google. Intenta de nuevo.'],
    'Opening Google…': ['Abrindo o Google…', 'Abriendo Google…'],
    'Continue with your Google account.': ['Continue com sua conta Google.', 'Continúa con tu cuenta de Google.'],

    // Sign in: where the new passkey lives
    'Synced to your other devices. Add a backup any time in your account:': [
      'Sincronizada com seus outros dispositivos. Adicione uma reserva quando quiser, na sua conta:',
      'Sincronizada con tus otros dispositivos. Agrega un respaldo cuando quieras, en tu cuenta:'],
    'Your password manager keeps this passkey and syncs it to your other devices. A backup somewhere else keeps you in if you ever lose access to it.': [
      'Seu gerenciador de senhas guarda esta chave de acesso e a sincroniza com seus outros dispositivos. Com uma reserva em outro lugar, você continua entrando se perder o acesso a ele.',
      'Tu administrador de contraseñas guarda esta llave de acceso y la sincroniza con tus otros dispositivos. Con un respaldo en otro lugar, podrás seguir entrando si pierdes el acceso a él.'],
    'Saved on this device only. Add a backup soon in your account:': [
      'Salva só neste dispositivo. Adicione uma reserva em breve, na sua conta:',
      'Guardada solo en este dispositivo. Agrega pronto un respaldo en tu cuenta:'],
    'This passkey is saved on this device only. If the device is lost or reset, you can’t sign in. Add a backup now, while you’re here.': [
      'Esta chave de acesso está salva só neste dispositivo. Se ele for perdido ou restaurado, você não consegue entrar. Aproveite e adicione uma reserva agora.',
      'Esta llave de acceso está guardada solo en este dispositivo. Si se pierde o se restablece, no podrás entrar. Aprovecha y agrega un respaldo ahora.'],
    'Add a backup passkey any time in your account:': [
      'Adicione uma chave de acesso reserva quando quiser, na sua conta:', 'Agrega una llave de acceso de respaldo cuando quieras, en tu cuenta:'],
    'Your browser or password manager keeps this passkey. Add a backup so losing one device never locks you out.': [
      'Seu navegador ou gerenciador de senhas guarda esta chave de acesso. Adicione uma reserva para não ficar sem acesso se perder um dispositivo.',
      'Tu navegador o administrador de contraseñas guarda esta llave de acceso. Agrega un respaldo para no quedarte sin acceso si pierdes un dispositivo.'],

    // Allow access
    'It will be able to': ['Este app vai poder', 'Podrá'],
    '{name} never sees your passkey.': ['{name} nunca vê sua chave de acesso.', '{name} nunca ve tu llave de acceso.'],
    'Allowing…': ['Permitindo…', 'Permitiendo…'],
    'Cancelling…': ['Cancelando…', 'Cancelando…'],
    'Done!': ['Pronto!', '¡Listo!'],
    'No problem.': ['Sem problema.', 'No hay problema.'],
    'Your sign-in timed out.': ['Sua sessão expirou.', 'Tu sesión venció.'],
    'This account can’t allow that.': ['Esta conta não pode permitir isso.', 'Esta cuenta no puede permitir eso.'],
    'Go back to {name} and try another account.': ['Volte para {name} e tente com outra conta.', 'Vuelve a {name} e intenta con otra cuenta.'],
    'Other access this app asks for': ['Outro acesso que este app pede', 'Otro acceso que pide esta app'],
    'Extra details': ['Outros dados', 'Otros datos'],
    'Know it’s you': ['Saber que é você', 'Saber que eres tú'],
    'Your Automagik ID': ['Seu Automagik ID', 'Tu Automagik ID'],
    'See your profile': ['Ver seu perfil', 'Ver tu perfil'],
    'Your name and picture': ['Seu nome e sua foto', 'Tu nombre y tu foto'],
    'Stay connected': ['Manter a conexão', 'Mantener la conexión'],
    'Keeps working while you’re away': ['Continua funcionando quando você não está', 'Sigue funcionando cuando no estás'],
    'See your Omni connections': ['Ver suas conexões do Omni', 'Ver tus conexiones de Omni'],
    'Check which Omni instances are attached': ['Ver quais instâncias do Omni estão vinculadas', 'Ver qué instancias de Omni están vinculadas'],
    'Attach or detach an Omni': ['Vincular ou desvincular um Omni', 'Vincular o desvincular un Omni'],
    'Start or cancel Omni pairing sessions': ['Iniciar ou cancelar pareamentos do Omni', 'Iniciar o cancelar vinculaciones de Omni'],
    'Read Alex chats': ['Ler conversas do Alex', 'Leer chats de Alex'],
    'View chat threads and message history': ['Ver conversas e histórico de mensagens', 'Ver conversaciones e historial de mensajes'],
    'Read Alex identity': ['Ler a identidade do Alex', 'Leer la identidad de Alex'],
    'View Alex instance identity and profile settings': ['Ver a identidade e o perfil da instância do Alex', 'Ver la identidad y el perfil de la instancia de Alex'],
    'Read Alex jobs': ['Ler tarefas do Alex', 'Leer tareas de Alex'],
    'View background job status and history': ['Ver status e histórico das tarefas em segundo plano', 'Ver estado e historial de las tareas en segundo plano'],
    'Read Alex mounts': ['Ler montagens do Alex', 'Leer montajes de Alex'],
    'View configured workspace and data mounts': ['Ver as montagens de dados e do espaço de trabalho', 'Ver los montajes de datos y del espacio de trabajo'],
    'Read Alex telemetry': ['Ler telemetria do Alex', 'Leer telemetría de Alex'],
    'View instance telemetry and health metrics': ['Ver telemetria e métricas de saúde da instância', 'Ver telemetría y métricas de salud de la instancia'],
    'Read voice telemetry': ['Ler telemetria de voz', 'Leer telemetría de voz'],
    'View voice session telemetry and metrics': ['Ver telemetria e métricas das sessões de voz', 'Ver telemetría y métricas de las sesiones de voz'],
    'Read waves telemetry': ['Ler telemetria de waves', 'Leer telemetría de waves'],
    'View waves telemetry and stream metrics': ['Ver telemetria de waves e métricas de stream', 'Ver telemetría de waves y métricas de stream'],
    'Build Alex bulletins': ['Gerar boletins do Alex', 'Generar boletines de Alex'],
    'Generate and compile bulletin outputs': ['Gerar e compilar boletins', 'Generar y compilar boletines'],
    'Read Alex bulletins': ['Ler boletins do Alex', 'Leer boletines de Alex'],
    'View generated bulletins and drafts': ['Ver boletins gerados e rascunhos', 'Ver boletines generados y borradores'],
    'Review Alex bulletins': ['Revisar boletins do Alex', 'Revisar boletines de Alex'],
    'Submit bulletin reviews and approvals': ['Enviar revisões e aprovações de boletins', 'Enviar revisiones y aprobaciones de boletines'],
    'Cancel Alex chats': ['Cancelar conversas do Alex', 'Cancelar chats de Alex'],
    'Stop active chat responses and runs': ['Interromper respostas e execuções em andamento', 'Detener respuestas y ejecuciones en curso'],
    'Send Alex messages': ['Enviar mensagens ao Alex', 'Enviar mensajes a Alex'],
    'Send prompts and messages to Alex': ['Enviar pedidos e mensagens ao Alex', 'Enviar pedidos y mensajes a Alex'],
    'Read Alex datasets': ['Ler conjuntos de dados do Alex', 'Leer conjuntos de datos de Alex'],
    'View training and evaluation datasets': ['Ver conjuntos de dados de treino e avaliação', 'Ver conjuntos de datos de entrenamiento y evaluación'],
    'Write Alex datasets': ['Editar conjuntos de dados do Alex', 'Editar conjuntos de datos de Alex'],
    'Create or update dataset entries': ['Criar ou atualizar itens dos conjuntos de dados', 'Crear o actualizar elementos de los conjuntos de datos'],
    'Propose guard changes': ['Propor mudanças nas proteções', 'Proponer cambios en las protecciones'],
    'Submit safety and guard policy proposals': ['Enviar propostas de políticas de segurança e proteção', 'Enviar propuestas de políticas de seguridad y protección'],
    'Read Alex guards': ['Ler proteções do Alex', 'Leer protecciones de Alex'],
    'View safety guard rules and evaluations': ['Ver regras e avaliações das proteções', 'Ver reglas y evaluaciones de las protecciones'],
    'Preview Alex identity': ['Pré-visualizar a identidade do Alex', 'Previsualizar la identidad de Alex'],
    'Preview pending identity configuration changes': ['Pré-visualizar mudanças pendentes na identidade', 'Previsualizar cambios pendientes en la identidad'],
    'Cancel Alex jobs': ['Cancelar tarefas do Alex', 'Cancelar tareas de Alex'],
    'Stop running background jobs': ['Interromper tarefas em segundo plano', 'Detener tareas en segundo plano'],
    'Read Alex judge runs': ['Ler execuções do avaliador do Alex', 'Leer ejecuciones del evaluador de Alex'],
    'View evaluation judge scores and results': ['Ver notas e resultados do avaliador', 'Ver puntajes y resultados del evaluador'],
    'Run Alex judge': ['Executar o avaliador do Alex', 'Ejecutar el evaluador de Alex'],
    'Execute evaluation judge runs': ['Iniciar execuções do avaliador', 'Iniciar ejecuciones del evaluador'],
    'Read Alex labels': ['Ler rótulos do Alex', 'Leer etiquetas de Alex'],
    'View dataset and run labels': ['Ver rótulos de dados e execuções', 'Ver etiquetas de datos y ejecuciones'],
    'Write Alex labels': ['Editar rótulos do Alex', 'Editar etiquetas de Alex'],
    'Create or update dataset and run labels': ['Criar ou atualizar rótulos de dados e execuções', 'Crear o actualizar etiquetas de datos y ejecuciones'],
    'Read Alex ontology': ['Ler a ontologia do Alex', 'Leer la ontología de Alex'],
    'View ontology definitions and schemas': ['Ver definições e esquemas da ontologia', 'Ver definiciones y esquemas de la ontología'],
    'Write Alex ontology': ['Editar a ontologia do Alex', 'Editar la ontología de Alex'],
    'Create or update ontology definitions': ['Criar ou atualizar definições da ontologia', 'Crear o actualizar definiciones de la ontología'],
    'Read SimWorld runs': ['Ler execuções do SimWorld', 'Leer ejecuciones de SimWorld'],
    'View simulation worlds and run results': ['Ver mundos de simulação e resultados', 'Ver mundos de simulación y resultados'],
    'Run SimWorld simulations': ['Executar simulações do SimWorld', 'Ejecutar simulaciones de SimWorld'],
    'Start and execute simulation runs': ['Iniciar e executar simulações', 'Iniciar y ejecutar simulaciones'],
    'Apply Alex deployments (privileged)': ['Aplicar implantações do Alex (privilegiado)', 'Aplicar despliegues de Alex (privilegiado)'],
    'Apply deployment changes to this Alex instance': ['Aplicar mudanças de implantação nesta instância do Alex', 'Aplicar cambios de despliegue en esta instancia de Alex'],
    'Plan Alex deployments (privileged)': ['Planejar implantações do Alex (privilegiado)', 'Planear despliegues de Alex (privilegiado)'],
    'Generate deployment plans for this Alex instance': ['Gerar planos de implantação para esta instância do Alex', 'Generar planes de despliegue para esta instancia de Alex'],
    'Read Alex deployments (privileged)': ['Ler implantações do Alex (privilegiado)', 'Leer despliegues de Alex (privilegiado)'],
    'Inspect deployment state and manifests': ['Ver o estado e os manifestos da implantação', 'Ver el estado y los manifiestos del despliegue'],
    'Rollback Alex deployments (privileged)': ['Reverter implantações do Alex (privilegiado)', 'Revertir despliegues de Alex (privilegiado)'],
    'Roll back this Alex instance to an earlier release': ['Voltar esta instância do Alex a uma versão anterior', 'Volver esta instancia de Alex a una versión anterior'],
    'Control Alex fleet (privileged)': ['Controlar a frota do Alex (privilegiado)', 'Controlar la flota de Alex (privilegiado)'],
    'Start, stop, or reconfigure fleet nodes': ['Iniciar, parar ou reconfigurar nós da frota', 'Iniciar, detener o reconfigurar nodos de la flota'],
    'Read Alex fleet (privileged)': ['Ler a frota do Alex (privilegiado)', 'Leer la flota de Alex (privilegiado)'],
    'Inspect fleet topology and node status': ['Ver a topologia da frota e o status dos nós', 'Ver la topología de la flota y el estado de los nodos'],
    'Write Alex guards (privileged)': ['Editar proteções do Alex (privilegiado)', 'Editar protecciones de Alex (privilegiado)'],
    'Modify active safety and guard policies': ['Mudar políticas ativas de segurança e proteção', 'Cambiar políticas activas de seguridad y protección'],
    'Write Alex identity (privileged)': ['Editar a identidade do Alex (privilegiado)', 'Editar la identidad de Alex (privilegiado)'],
    'Modify Alex instance identity configuration': ['Mudar a configuração de identidade da instância do Alex', 'Cambiar la configuración de identidad de la instancia de Alex'],
    'Write Alex mounts (privileged)': ['Editar montagens do Alex (privilegiado)', 'Editar montajes de Alex (privilegiado)'],
    'Attach, modify, or remove workspace mounts': ['Adicionar, mudar ou remover montagens do espaço de trabalho', 'Agregar, cambiar o quitar montajes del espacio de trabajo'],

    // Connect a device, and the last page of a terminal's sign-in
    'Code from your terminal': ['Código do seu terminal', 'Código de tu terminal'],
    'Taking you to sign in…': ['Levando você para entrar…', 'Llevándote a iniciar sesión…'],
    'Enter another code': ['Digitar outro código', 'Ingresar otro código'],
    'You can close this tab and return to your terminal.': ['Você pode fechar esta aba e voltar ao terminal.', 'Puedes cerrar esta pestaña y volver a tu terminal.'],
    'Enter the code your terminal shows.': ['Digite o código que aparece no terminal.', 'Ingresa el código que muestra tu terminal.'],
    'Type the code from your terminal, like ABCD-EFGH.': ['Digite o código do terminal, como ABCD-EFGH.', 'Escribe el código de tu terminal, como ABCD-EFGH.'],
    'That code isn’t right. Check your terminal and try again.': ['Esse código não está certo. Confira o terminal e tente de novo.', 'Ese código no es correcto. Revisa tu terminal e intenta de nuevo.'],
    'Allow {name} only if you started it and the code matches.': [
      'Só permita {name} se foi você quem iniciou e o código for o mesmo.', 'Permite {name} solo si tú lo iniciaste y el código coincide.'],
    'Code {code}': ['Código {code}', 'Código {code}'],
    'Sign in with your passkey first.': ['Primeiro, entre com sua chave de acesso.', 'Primero, inicia sesión con tu llave de acceso.'],
    'Use your passkey to connect the device.': ['Use sua chave de acesso para conectar o dispositivo.', 'Usa tu llave de acceso para conectar el dispositivo.'],
    'You’re signed in to {name} — you can close this tab and return to your terminal.': [
      'Você entrou em {name}. Pode fechar esta aba e voltar ao terminal.', 'Iniciaste sesión en {name}. Puedes cerrar esta pestaña y volver a tu terminal.'],
    'Nothing was connected. You can close this tab.': ['Nada foi conectado. Você pode fechar esta aba.', 'No se conectó nada. Puedes cerrar esta pestaña.'],
    'This code was used': ['Este código já foi usado', 'Este código ya se usó'],
    'That code was already answered.': ['Esse código já foi respondido.', 'Ese código ya se respondió.'],
    'This code has expired': ['Este código expirou', 'Este código venció'],
    'That code ran out.': ['Esse código expirou.', 'Ese código venció.'],
    'Start the sign-in again in your terminal for a new code.': [
      'Comece a entrada de novo no terminal para receber outro código.', 'Inicia sesión de nuevo en tu terminal para recibir otro código.'],
    'That code belongs to another account.': ['Esse código é de outra conta.', 'Ese código es de otra cuenta.'],
    'Sign in with the account that started it, or start again in your terminal.': [
      'Entre com a conta que o iniciou ou comece de novo no terminal.', 'Inicia sesión con la cuenta que lo inició o empieza de nuevo en tu terminal.'],
    'Taking you back to your device…': ['Levando você de volta ao dispositivo…', 'Llevándote de vuelta a tu dispositivo…'],
    'Use {name}': ['Usar {name}', 'Usar {name}'],
    'Its requests carry your Automagik ID': ['As solicitações levam seu Automagik ID', 'Sus solicitudes llevan tu Automagik ID'],
    'Signed in as {name}': ['Você entrou como {name}', 'Iniciaste sesión como {name}'],
    'Signed in with Automagik ID': ['Você entrou com o Automagik ID', 'Iniciaste sesión con Automagik ID'],
    'All set!': ['Tudo certo!', '¡Todo listo!'],

    // Your account: profile
    'Your account': ['Sua conta', 'Tu cuenta'],
    'Automagik user': ['Usuário Automagik', 'Usuario de Automagik'],
    'Sign in to manage your profile picture and passkeys.': [
      'Entre para gerenciar sua foto de perfil e suas chaves de acesso.', 'Inicia sesión para administrar tu foto de perfil y tus llaves de acceso.'],
    'Profile picture': ['Foto de perfil', 'Foto de perfil'],
    'Use a PNG, JPEG or WebP up to 256 KiB. Apps you sign in to can display your photo.': [
      'Use PNG, JPEG ou WebP de até 256 KiB. Os apps em que você entra podem mostrar sua foto.',
      'Usa PNG, JPEG o WebP de hasta 256 KiB. Las apps donde inicias sesión pueden mostrar tu foto.'],
    'Choose photo': ['Escolher foto', 'Elegir foto'],
    'Change photo': ['Trocar foto', 'Cambiar foto'],
    'Remove photo': ['Remover foto', 'Quitar foto'],
    'Choose a valid PNG, JPEG or WebP image.': ['Escolha uma imagem PNG, JPEG ou WebP válida.', 'Elige una imagen PNG, JPEG o WebP válida.'],
    'Choose a photo no larger than 256 KiB.': ['Escolha uma foto de até 256 KiB.', 'Elige una foto de hasta 256 KiB.'],
    'Shrinking photo…': ['Reduzindo a foto…', 'Reduciendo la foto…'],
    'Uploading photo…': ['Enviando a foto…', 'Subiendo la foto…'],
    'Removing photo…': ['Removendo a foto…', 'Quitando la foto…'],
    'Profile picture updated.': ['Foto de perfil atualizada.', 'Foto de perfil actualizada.'],
    'Profile picture removed.': ['Foto de perfil removida.', 'Foto de perfil eliminada.'],
    'Could not upload the photo. Try again.': ['Não foi possível enviar a foto. Tente de novo.', 'No se pudo subir la foto. Intenta de nuevo.'],
    'Could not remove the photo. Try again.': ['Não foi possível remover a foto. Tente de novo.', 'No se pudo quitar la foto. Intenta de nuevo.'],
    'Too many photo changes. Try again in {count} second.': ['Muitas trocas de foto. Tente de novo em {count} segundo.', 'Demasiados cambios de foto. Intenta de nuevo en {count} segundo.'],
    'Too many photo changes. Try again in {count} seconds.': ['Muitas trocas de foto. Tente de novo em {count} segundos.', 'Demasiados cambios de foto. Intenta de nuevo en {count} segundos.'],
    'You can try again now.': ['Você já pode tentar de novo.', 'Ya puedes intentar de nuevo.'],
    'Your session ended. Sign in again.': ['Sua sessão terminou. Entre de novo.', 'Tu sesión terminó. Inicia sesión de nuevo.'],
    'Could not load your account. Try again.': ['Não foi possível carregar sua conta. Tente de novo.', 'No se pudo cargar tu cuenta. Intenta de nuevo.'],
    'Could not sign out. Try again.': ['Não foi possível sair. Tente de novo.', 'No se pudo cerrar sesión. Intenta de nuevo.'],

    // Your account: language. The languages' own names are never translated.
    'Language': ['Idioma', 'Idioma'],
    'Automatic': ['Automático', 'Automático'],
    'Automatic ({language})': ['Automático ({language})', 'Automático ({language})'],
    'Apps use this the next time you sign in to them. Automatic follows your browser.': [
      'Os apps usam isto na próxima vez que você entrar neles. Automático segue seu navegador.',
      'Las apps usan esto la próxima vez que inicies sesión en ellas. Automático sigue a tu navegador.'],
    'Saving language…': ['Salvando o idioma…', 'Guardando el idioma…'],
    'Language set to {language}.': ['Idioma definido: {language}.', 'Idioma elegido: {language}.'],
    'Could not save your language. Try again.': ['Não foi possível salvar o idioma. Tente de novo.', 'No se pudo guardar el idioma. Intenta de nuevo.'],
    'Too many language changes. Try again in {count} second.': ['Muitas trocas de idioma. Tente de novo em {count} segundo.', 'Demasiados cambios de idioma. Intenta de nuevo en {count} segundo.'],
    'Too many language changes. Try again in {count} seconds.': ['Muitas trocas de idioma. Tente de novo em {count} segundos.', 'Demasiados cambios de idioma. Intenta de nuevo en {count} segundos.'],

    // Your account: ways in
    'Ways in': ['Formas de entrar', 'Formas de entrar'],
    'Passkeys': ['Chaves de acesso', 'Llaves de acceso'],
    'Passkey': ['Chave de acesso', 'Llave de acceso'],
    '{count} passkey': ['{count} chave de acesso', '{count} llave de acceso'],
    '{count} passkeys': ['{count} chaves de acesso', '{count} llaves de acceso'],
    'Security key or phone': ['Chave de segurança ou celular', 'Llave de seguridad o teléfono'],
    '{browser} on {platform}': ['{browser} no {platform}', '{browser} en {platform}'],
    'New': ['Nova', 'Nueva'],
    'Synced': ['Sincronizada', 'Sincronizada'],
    'On one device': ['Em um dispositivo', 'En un dispositivo'],
    '· Added {date}': ['· Adicionada em {date}', '· Agregada el {date}'],
    'Only one way in': ['Só uma forma de entrar', 'Solo una forma de entrar'],
    'It’s synced to your other devices. Add a backup somewhere else in case you lose access to your password manager.': [
      'Ela está sincronizada com seus outros dispositivos. Adicione uma reserva em outro lugar, caso perca o acesso ao seu gerenciador de senhas.',
      'Está sincronizada con tus otros dispositivos. Agrega un respaldo en otro lugar por si pierdes el acceso a tu administrador de contraseñas.'],
    'It lives on one device. If that device is lost or reset, you can’t sign in. Add a backup on another device.': [
      'Ela fica em um só dispositivo. Se ele for perdido ou restaurado, você não consegue entrar. Adicione uma reserva em outro dispositivo.',
      'Está en un solo dispositivo. Si se pierde o se restablece, no podrás entrar. Agrega un respaldo en otro dispositivo.'],
    'Add a passkey': ['Adicionar chave de acesso', 'Agregar llave de acceso'],
    'Confirm with a passkey': ['Confirmar com chave de acesso', 'Confirmar con llave de acceso'],
    'Not now': ['Agora não', 'Ahora no'],
    'Save it somewhere new: another device, a security key or a different password manager.': [
      'Salve em um lugar novo: outro dispositivo, uma chave de segurança ou outro gerenciador de senhas.',
      'Guárdala en un lugar nuevo: otro dispositivo, una llave de seguridad u otro administrador de contraseñas.'],
    'That passkey is for another account. You’re signed in to it now.': [
      'Essa chave de acesso é de outra conta. Agora você está nela.', 'Esa llave de acceso es de otra cuenta. Ahora estás en ella.'],
    'Quick check first: use a passkey you already have.': [
      'Antes, uma confirmação rápida: use uma chave de acesso que você já tem.', 'Primero, una verificación rápida: usa una llave de acceso que ya tengas.'],
    'Sign in again before adding a passkey.': ['Entre de novo antes de adicionar uma chave de acesso.', 'Inicia sesión de nuevo antes de agregar una llave de acceso.'],
    'Follow the prompt…': ['Siga as instruções…', 'Sigue las indicaciones…'],
    'Follow the prompt to save your new passkey.': ['Siga as instruções para salvar sua nova chave de acesso.', 'Sigue las indicaciones para guardar tu nueva llave de acceso.'],
    'Saving…': ['Salvando…', 'Guardando…'],
    'No passkeys yet. You sign in with Google.': ['Nenhuma chave de acesso ainda. Você entra com o Google.', 'Aún no tienes llaves de acceso. Inicias sesión con Google.'],
    'No passkeys yet. You sign in with WhatsApp.': ['Nenhuma chave de acesso ainda. Você entra com o WhatsApp.', 'Aún no tienes llaves de acceso. Inicias sesión con WhatsApp.'],
    'No passkeys yet.': ['Nenhuma chave de acesso ainda.', 'Aún no tienes llaves de acceso.'],
    'Couldn’t load your passkeys.': ['Não foi possível carregar suas chaves de acesso.', 'No se pudieron cargar tus llaves de acceso.'],
    'First, confirm it’s you with a passkey you already have.': [
      'Primeiro, confirme que é você com uma chave de acesso que já tem.', 'Primero, confirma que eres tú con una llave de acceso que ya tengas.'],
    'Open this page in an up-to-date Safari, Chrome, Edge or Firefox to add a passkey.': [
      'Para adicionar uma chave de acesso, abra esta página em uma versão atual do Safari, Chrome, Edge ou Firefox.',
      'Para agregar una llave de acceso, abre esta página en una versión actual de Safari, Chrome, Edge o Firefox.'],
    'You have {count} ways in.': ['Você tem {count} formas de entrar.', 'Tienes {count} formas de entrar.'],
    'You just made your passkey, so this takes one step.': [
      'Você acabou de criar sua chave de acesso, então é um passo só.', 'Acabas de crear tu llave de acceso, así que es un solo paso.'],
    'One passkey is one way in. Let’s add a backup.': [
      'Uma chave de acesso é uma forma de entrar. Vamos adicionar uma reserva.', 'Una llave de acceso es una forma de entrar. Agreguemos un respaldo.'],
    'Passkey added. Sign in with it when a device or app asks for a passkey.': [
      'Chave de acesso adicionada. Entre com ela quando um dispositivo ou app pedir.', 'Llave de acceso agregada. Úsala cuando un dispositivo o una app te la pida.'],
    'Backup saved. You have {count} ways in now!': ['Reserva salva. Agora você tem {count} formas de entrar!', 'Respaldo guardado. ¡Ahora tienes {count} formas de entrar!'],
    'Passkey saved. You have {count} ways in now!': [
      'Chave de acesso salva. Agora você tem {count} formas de entrar!', 'Llave de acceso guardada. ¡Ahora tienes {count} formas de entrar!'],
    'It’s been a few minutes. Confirm it’s you first.': ['Já se passaram alguns minutos. Antes, confirme que é você.', 'Pasaron unos minutos. Primero, confirma que eres tú.'],
    'Cancelled. Nothing was added.': ['Cancelado. Nada foi adicionado.', 'Cancelado. No se agregó nada.'],
    'This device already has your passkey. Save the backup somewhere else.': [
      'Este dispositivo já tem sua chave de acesso. Salve a reserva em outro lugar.', 'Este dispositivo ya tiene tu llave de acceso. Guarda el respaldo en otro lugar.'],
    'That passkey didn’t work here. Try again.': ['Essa chave de acesso não funcionou aqui. Tente de novo.', 'Esa llave de acceso no funcionó aquí. Intenta de nuevo.'],

    // Your account: Google and Workspace
    'Connect Google': ['Conectar o Google', 'Conectar Google'],
    'Disconnect Google': ['Desconectar o Google', 'Desconectar Google'],
    'Connect Workspace apps': ['Conectar apps do Workspace', 'Conectar apps de Workspace'],
    'Google connected': ['Google conectado', 'Google conectado'],
    'Google connected · {domain}': ['Google conectado · {domain}', 'Google conectado · {domain}'],
    'Google available': ['Google disponível', 'Google disponible'],
    'Google connected.': ['Google conectado.', 'Google conectado.'],
    'Google disconnected.': ['Google desconectado.', 'Google desconectado.'],
    'That Google account could not be linked.': ['Não foi possível vincular essa conta Google.', 'No se pudo vincular esa cuenta de Google.'],
    'Could not connect Google. Try again.': ['Não foi possível conectar o Google. Tente de novo.', 'No se pudo conectar Google. Intenta de nuevo.'],
    'Could not disconnect Google. Try again.': ['Não foi possível desconectar o Google. Tente de novo.', 'No se pudo desconectar Google. Intenta de nuevo.'],
    'Sign in again with a passkey before connecting Google.': [
      'Entre de novo com uma chave de acesso antes de conectar o Google.', 'Inicia sesión de nuevo con una llave de acceso antes de conectar Google.'],
    'Sign in again before disconnecting Google.': ['Entre de novo antes de desconectar o Google.', 'Inicia sesión de nuevo antes de desconectar Google.'],
    'Add a passkey before disconnecting Google.': [
      'Adicione uma chave de acesso antes de desconectar o Google.', 'Agrega una llave de acceso antes de desconectar Google.'],
  };

  const root = document.documentElement;
  const supported = value => (LOCALES.includes(value) ? value : null);
  let locale = supported(root.lang) || 'en';

  /** The phrase in the page's language, with each `{name}` filled in. */
  function t(phrase, values = {}) {
    const known = locale !== 'en' && Object.hasOwn(PHRASES, phrase) ? PHRASES[phrase][LOCALES.indexOf(locale) - 1] : '';
    return (known || phrase.split('##')[0]).replace(/\{(\w+)\}/g, (all, name) => (Object.hasOwn(values, name) ? values[name] : all));
  }

  // The browser's own language: the first one it lists that the pages speak, as the Worker reads
  // Accept-Language.
  function browserLocale() {
    for (const tag of navigator.languages || [navigator.language]) {
      const language = String(tag).toLowerCase().split('-', 1)[0];
      const found = LOCALES.find(each => each.split('-', 1)[0] === language);
      if (found) return found;
    }
    return 'en';
  }

  // The words in the page's own HTML: each text or attribute that is a known phrase, once, before
  // any script or answer puts a person's or an app's name on the page.
  const written = [];
  const note = (read, write) => {
    const text = read();
    const phrase = text ? text.trim() : '';
    if (Object.hasOwn(PHRASES, phrase)) written.push({ read, write, text, phrase, shown: text });
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement.closest('script,style,noscript')) note(() => node.data, text => { node.data = text; });
  }
  for (const name of ['aria-label', 'alt']) {
    for (const node of root.querySelectorAll(`[${name}]`)) {
      note(() => node.getAttribute(name), text => node.setAttribute(name, text));
    }
  }
  function paint() {
    root.lang = locale;
    for (const each of written) {
      // A script has since put something else there.
      if (each.read() !== each.shown) continue;
      each.shown = each.text.replace(each.phrase, () => t(each.phrase));
      each.write(each.shown);
    }
  }
  paint();
  // id.css keeps a page that is not in English unseen until here.
  root.dataset.worded = '';

  /**
   * Speak the person's own language, or their browser's when they chose none (or nobody is
   * signed in). True when that changed the page's language: the caller redraws its own words.
   */
  function speak(preference) {
    const next = supported(preference) || browserLocale();
    if (next === locale) return false;
    locale = next;
    paint();
    return true;
  }

  return { t, speak, locale: () => locale };
})();

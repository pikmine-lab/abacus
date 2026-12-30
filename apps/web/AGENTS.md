# Le front d'abacus

Ce fichier porte les règles de construction du front : quel composant pour quel besoin,
les pièges React et Next qui nous ont déjà coûté un bug, et ce que chaque écran doit dire.

Ce qui se voit (palette, densité, forme des marques d'un graphe, ton des textes) est dans
`DESIGN.md`, à la racine. Ce que l'application fait et pourquoi est dans le code du
domaine : `migrations/*.sql` pour ce que le schéma garantit, `packages/core/src/services/`
pour ce que chaque geste fait et refuse. Une règle d'écran ci-dessous dit comment un geste
se présente, jamais ce qu'il autorise : ça, c'est le service qui le tranche, et les deux
interfaces le lisent au même endroit.

Impeccable est installé pour le projet : une montée de version se lance une fois et se
commite (`npx impeccable install --scope=project --providers=claude-code -y --force`). Pas
de copie globale, que Claude Code ferait passer devant celle du projet.

Le hook lit le `.impeccable/` du dossier où tourne la session, la racine en temps normal :
une exception du détecteur ou un réglage du hook s'enregistre depuis la racine.

## Les textes et les formats

- **Aucun texte affiché n'est écrit dans un composant.** Libellé, phrase, `aria-label`,
  `title`, `placeholder`, titre de page, message d'erreur : tout vit dans les catalogues de
  `src/i18n/messages/<langue>/`, un fichier par groupe d'écrans, et se lit par
  `useTranslations` (composant client ou serveur synchrone) ou `getTranslations` (serveur
  asynchrone, action). Le français fait référence : ses clés typent les appels, et un test
  exige que chaque autre langue ait exactement les mêmes clés et les mêmes arguments. Une
  phrase qui porte une valeur passe par un argument ICU, jamais par une concaténation, et
  un pluriel par `plural`.
- **Un montant ou une date passe par les formateurs de la langue** : `useFormat()`
  (`src/lib/format.ts`) ou `getFormat()` (`src/lib/format-server.ts`). Un `toLocaleString('fr-FR')`
  ou un nom de mois écrit en dur écrirait des chiffres français sous une page anglaise.
- **La langue se résout dans `src/i18n/request.ts`** : la préférence du profil, sinon celle
  du navigateur, sinon le français. Ni l'URL ni un cookie ne la portent. Seule la page
  Réglages l'écrit, et le MCP par `manage_preferences`.

## Le système de composants

**Un besoin d'interface passe d'abord par le système, jamais par un élément natif.** La
base est shadcn/ui (style new-york), installée par son CLI dans `src/components/ui/`. Une
date se saisit avec `Calendar` + `Popover` (locale `CALENDAR_LOCALE`), un choix exclusif avec `Tabs`,
une liste déroulante avec `Select` Radix, une confirmation destructive avec `AlertDialog`,
un panneau avec `Sheet`. Un `<input type="date">` ou un `<select>` du navigateur casse la
palette, ignore le thème et ne se comporte pas comme le reste : si un composant manque, il
s'ajoute par `shadcn add` avant d'écrire l'écran. La règle vaut aussi quand le cas paraît
trop petit pour mériter le composant (une ligne d'échéancier, un champ dans un tableau) :
c'est précisément là que les écarts s'accumulent.

Ces fichiers nous appartiennent (modèle shadcn) ; les divergences volontaires avec le
registre sont locales et motivées, en commentaire, sur place.

Quatre contrôles ne se prennent pas dans le catalogue tel quel :

- **Une devise se choisit dans un combobox recherchable** (`CurrencySelect`), jamais dans
  un Select brut : ~180 codes n'ont ni vue d'ensemble ni tri utile (le problème du
  sélecteur de pays, mesuré par Baymard). La recherche matche le code et le nom dans la
  langue affichée, accents ignorés (« etats » trouve USD), le code passant devant ; les devises courantes
  ouvrent la liste, le déclencheur reste compact et montre le code, EUR par défaut. Posé à
  côté du montant, dont il qualifie l'unité.
- **Un mois se choisit dans une grille d'année** (`MonthField`), jamais dans un Select :
  une liste de mois fait chercher une valeur que la personne connaît déjà, ce que NN/g
  donne en exemple contre les dropdowns, et une année en déborde le plafond de dix options
  qu'elle accorde à un dropdown de date. Douze boutons montrent l'année entière, donc un
  mois est à un clic et une autre année à deux. Même forme que `DateField` (déclencheur +
  popover), parce que c'est la même chose d'un cran plus grossier ; `react-day-picker`
  s'arrête au jour, d'où la grille composée sur `Popover`.
- **Un libellé libre qui se réutilise propose ceux qui existent** (`SuggestField`) : le
  groupe d'une catégorie retapé à la main dérive en quasi-doublons (« Loisir »,
  « loisirs »), chacun devenant son propre groupe. Le champ reste libre, les valeurs en
  usage s'ouvrent dessous ; focalisé alors qu'il est rempli, il propose toutes les autres,
  pour déplacer l'entrée. Jamais une `datalist` native, qui ignore le thème.
- **Un mouvement à relier se cherche** (`MovementPicker`), jamais dans une liste fixe : on
  relie un mouvement précis, souvent ancien, et une liste ne tient que les plus récents.
  La saisie part au serveur, qui cherche dans tout l'historique avec la règle de la
  recherche des mouvements et du MCP (`searchTerms`) ; avant toute frappe, la liste
  s'ouvre sur les créances en attente puis les derniers mouvements.

## Formulaires, actions et URL

- **La validation est la nôtre, pas celle du navigateur.** Les formulaires sont en
  `noValidate` : `required` sur un Select Radix n'a pas d'input natif à valider, et le
  navigateur ancrait sa bulle sur un champ que l'utilisateur n'éditait même pas. Chaque
  action renvoie ses messages **par champ** ; le formulaire les diffuse par contexte et le
  champ concerné les affiche, en rouge, avec son libellé et son contour. Une saisie refusée
  n'est jamais perdue : les champs texte tiennent leur valeur en état, car React
  réinitialise un champ non contrôlé dès qu'une action se termine, ce qui est juste après
  un succès et faux après une erreur.
- **Un contrôle qui s'envoie tout seul ne vit pas dans un formulaire.** Corollaire du point
  précédent : React réinitialise le formulaire dès que l'action se termine, le Select Radix
  restaure alors la valeur qu'il avait au montage, et l'envoi automatique repart pour
  réécrire l'ancienne valeur par-dessus la nouvelle. Un geste sans bouton d'envoi appelle
  l'action directement, sa valeur en argument, et affiche son échec à côté de lui.
- **Les montants se formatent pendant la frappe** (`AmountInput`) : `2000000` devient
  `2 000 000` avant la fin de la saisie, quand un zéro de trop est encore bon marché à voir.
  Le champ visible porte le texte groupé, un champ caché porte la valeur machine ; le
  serveur ne devine jamais ce qu'un espace voulait dire.
- **Un filtre d'URL n'est jamais cru** : un identifiant qui n'a pas la forme voulue, ou qui
  ne désigne rien chez cet utilisateur, est ignoré côté serveur et retombe sur « tous » côté
  contrôle. Une URL bricolée ne casse pas la page.
- **Un tri se lit dans l'URL et se calcule là où la liste se coupe.** Les critères d'une
  liste et leur sens d'ouverture sont déclarés par le service qui la construit
  (`MOVEMENT_SORTS`, `POSITION_SORTS`…), jamais par l'écran : les deux interfaces
  ordonnent alors la même liste de la même façon. La page résout le paramètre en un
  `Sorter` (`src/lib/sort.ts`) et le passe à ses en-têtes ; `SortHead` sert une vraie `Table`,
  `SortColumn` un en-tête de colonnes fait à la main, `SortMenu` une liste de blocs, et il
  se réduit à une bascule quand la liste n'a qu'un critère. Une liste tronquée (mouvements,
  opérations) trie en SQL, sinon la limite couperait avant l'ordre et la page serait
  classée à la place de la liste ; une liste chargée entière trie dans son service, au
  collateur français.
- **Une liste longue se lit par `usePages` et `ShowMore`** (`src/components/show-more.tsx`) :
  la page rend le début, « Afficher plus » ajoute la suite dessous. La position de lecture
  (`next`) peut porter un nom : elle se poste, jamais dans une adresse ni dans un journal.
- **`aria-sort` ne sort pas d'une table.** Il vit sur la cellule d'en-tête d'une vraie
  `<table>` (les mouvements) ; ailleurs les rangées sont des flex et poser les rôles ARIA
  d'un tableau pour l'attribut ferait promettre une structure qui n'existe pas. Le bouton
  de tri porte alors tout ce qu'il faut annoncer, critère et sens compris.
- **Un retour repasse par l'historique.** Les liens qui traversent les pages se taguent
  `?from=<clé>` ; `BackLink` lit ce tag et affiche un retour nommé dans le header, par
  `router.back()`, donc la période et les filtres de la page quittée sont retrouvés intacts.
  Il ne retombe sur la route nue que sans historique (lien collé). Une page qui appartient à
  une autre (le régime d'une activité, sous sa fiche dans Réglages) nomme ce parent quand
  aucun tag ne l'accompagne (`PageHeader parent`) : elle n'est jamais un cul-de-sac.
- **L'état de la barre latérale est lu côté serveur** dans le cookie `sidebar_state`, pour
  que le premier rendu ait déjà la bonne largeur.
- **Le mois compté se résout en trois endroits, dans cet ordre** : le paramètre d'URL, le
  cookie, la préférence du profil (`src/lib/reading.ts`). Ce n'est pas un cadrage d'écran
  comme la période ou le tri. La bascule n'écrit que l'URL ; `src/proxy.ts` en tire le cookie
  qui fait suivre le choix d'un écran à l'autre, et l'efface à chaque chargement de
  document, pour qu'aucun état invisible ne survive à un rechargement. Le paramètre est
  toujours écrit en clair, jamais retiré sur la valeur par défaut, sinon l'écran
  repasserait au cookie. Seule la page Réglages écrit la préférence, et l'écrire efface le
  cookie.
- **Une préférence d'affichage se lit dans le profil, et nulle part ailleurs.** Le dessin du
  classement de l'Analyse (ruban ou barres) n'a ni paramètre d'URL ni cookie, contrairement
  au mois compté : il ne change aucun chiffre, il n'y a donc rien à partager ni à basculer le
  temps d'une visite. Seule la page Réglages l'écrit, et le MCP par `manage_preferences`. La
  carte n'est pas un dessin du classement mais une autre lecture qu'on ouvre le temps d'une
  visite : elle vit dans l'URL (`view`), avec l'endroit où elle regarde (`at`) et le bloc
  choisi (`focus`). Elle s'ouvre sur la dimension du classement (`by`), que les deux lectures
  partagent pour qu'une question posée à l'une se poursuive sur l'autre. Changer de lecture,
  de sens ou de dimension relâche `at` et `focus`.
- **Une adresse réécrite sans navigation passe par `history.replaceState(null, …)`.** Avec
  l'état d'historique de Next en premier argument, Next prend l'appel pour le sien, ne met
  pas son routeur à jour, et le retour arrière ramène l'ancienne adresse. Et un retour arrière
  restaure le rendu serveur de la première visite : un composant qui tient son état dans
  l'adresse le relit dans `window.location` à son montage, pas dans ses props.
- **Une infobulle ne s'accroche pas à un onglet, mais à ce qu'il contient.** Le déclencheur
  Radix et l'onglet écrivent tous deux `data-state`, et celui de l'infobulle efface l'onglet
  actif.
- **Un cadre qui se redessine a sa hauteur en CSS, pas après mesure.** Une hauteur provisoire
  raccourcit la page le temps d'un rendu, et le navigateur remonte le défilement avec elle.
- **Ce qui s'exécute avant le rendu vit dans `src/proxy.ts`** (le `middleware` des
  anciennes versions de Next). Next y masque ses propres en-têtes RSC, pour empêcher qu'une navigation
  réponde autrement qu'un chargement de page : distinguer les deux, quand c'est
  justement ce qu'on veut, passe par `Sec-Fetch-Dest`, en-tête du navigateur. Le proxy est
  empaqueté à part du rendu, donc il n'importe rien de `lib/` : ce qu'il partage se
  répète sur place, avec le renvoi vers la définition.
- **Rien n'est dessiné avant mesure du conteneur.** Une largeur devinée pousse les marques
  hors cadre au lieu de les mettre à l'échelle ; la place est réservée par `minHeight` pour
  éviter le saut.
- **Les séries visibles d'un graphe sont un état**, pour que les bascules de la légende
  survivent à un recadrage. Il se resynchronise quand le jeu de lignes change d'identité,
  **pendant le rendu et non dans un effet** : initialisé au seul montage, il désignait après
  un changement de lecture des séries disparues, et le filtre ne laissait plus rien passer.

## Le panneau de saisie

- **Un panneau latéral** (`EntrySheet`) déclenché par un bouton `+ …` en haut à droite. Le
  panneau **reste ouvert après un envoi réussi** et les champs se vident, parce que
  déclarer se fait par salves. Un accusé discret confirme (`successLabel`). Par défaut il
  recouvre la page, la liste visible derrière.
- **Un écran enveloppé dans `EntryDock` range le panneau à côté de la liste** à partir de
  1280 px (Mouvements) : non modal, sans voile, un clic ou un focus dans la liste ne le
  ferme pas, et la page lui laisse sa largeur. Déclarer et corriger une ligne y partagent
  une seule place, ouvrir l'un ferme l'autre ; `useEntryPanel` donne à chaque panneau son
  état, et hors d'un dock il se comporte comme partout ailleurs. Ce qu'il resserre (la
  table, l'en-tête qui porte des actions) lit sa largeur en container query (`@container`),
  jamais en breakpoint d'écran : la largeur de l'écran ne change pas quand le panneau
  s'ouvre.
- **Les actions d'une ligne vivent dans un menu `⋯` à son extrémité**, jamais étalées
  dedans : une ligne est d'abord quelque chose à lire, et ses contrôles ne doivent pas
  concurrencer ses chiffres. Vaut pour les engagements (changer le montant, résilier) et les
  comptes (pointer, modifier, clore). Un mouvement n'en a pas : toute sa ligne l'ouvre en
  lecture, et ses gestes partent de là (`MovementPanel`, `MovementOpener`). Ce qui reste
  dans la ligne n'est pas une action mais un attribut : le jugement d'un abonnement se
  change d'un geste pendant la revue « que couper ? ».
- **Un écran où l'on vient régler une entrée, pas lire des chiffres, fait l'inverse**
  (Réglages, le régime d'une activité) : une partie à la fois, sa liste dans un volet qui
  défile seul, et la fiche de l'entrée choisie à côté, qui porte ses champs et tous ses
  gestes, le destructif en dernier (`MasterDetail`). La ligne ne porte que ce qui la
  distingue des autres ; une liste qui grossit ne rallonge jamais la page. La partie et
  l'entrée vivent dans l'URL, et ces liens internes ne gardent pas `?from=` : le retour
  nommé reculerait d'un pas au lieu de ramener d'où l'on vient.
- **Corriger est aussi accessible que saisir** : la correction s'ouvre dans le même panneau
  que la déclaration, la suppression derrière une confirmation. Une correction ne touche
  jamais les liens d'origine (échéance, pointage) : le panneau le dit quand la ligne en
  porte un.
- **Ouvrir un mouvement ne lit que lui.** Le panneau de lecture le demande à sa route
  (`/api/movements/<id>`) et réécrit l'adresse en place (`?movement=`), sans navigation :
  la liste ne porte que ce que ses lignes affichent, et l'ouvrir ne recharge jamais la page.
  Seuls enregistrer, supprimer et déclarer rafraîchissent la page, parce que la ligne et les
  totaux changent.
- **Un engagement n'a pas de page : un lien vers lui mène à sa ligne.** L'adresse de
  l'écran qui le liste porte `?commitment=<id>` ; sa ligne se marque `data-commitment`, et
  `CommitmentFocus` l'amène à l'écran, ouvre les replis qui la contiennent et la lave.

## Ce que chaque écran doit dire

### Mouvements, avances et créances

- **Une avance se lit lien par lien** (`ShareLinks`). Chaque personne qui doit une part a son
  propre encadré : qui, sa part, ce qui en est revenu, et un [−] au bout. Dessous, les
  ajouts : attendre un remboursement, relier un revenu déjà reçu (remboursé avant d'être
  déclaré). La part se saisit en euros **ou** en pourcentage, deux champs qui se répondent :
  un partage à quatre se pense en pourcentage, un article prêté dans un panier commun en
  euros. Celui qu'on tape fait foi, l'autre suit. Quand l'argent est déjà revenu au moment
  de déclarer, une case écrit les revenus dans la même transaction. Un abonnement et un
  financement déclarent leurs parts avec ce même bloc, le financement disant pour chacune si
  elle vaut à chaque échéance ou sur le total.
- **Retirer un lien qui porte de l'argent revenu se confirme, et se fait tout de suite.** Une
  part sans remboursement se retire avec l'enregistrement, comme un champ. Une part qui en a,
  ou le lien d'un revenu vers ce qu'il rembourse (son encadré « Rembourse »), se retire par
  son [−] derrière une confirmation qui dit que l'argent redevient un revenu, sans catégorie.
  Aucune liste réenvoyée par le formulaire ne la fait disparaître en silence.
- **Un revenu versé pour un engagement se relie depuis le même champ « Rembourse »**, groupe
  des engagements en cours : ce n'est pas une créance, personne ne doit rien, c'est de
  l'argent déjà là que les échéances consomment. Son encadré dit « Versé pour » et se
  détache comme un remboursement. Une échéance qui y a puisé le dit sous son montant, et
  la ligne de l'engagement dit ce qui reste de la réserve, ou, une fois l'engagement
  terminé, ce qui est devenu un revenu et quand.
- **Une créance est un travail à faire, pas un filtre.** Les avances non remboursées
  s'affichent en tête des mouvements, hors période : celle de quatre mois est exactement
  celle qu'on a oubliée. Une ligne par personne et par chose avancée : une note partagée à
  trois fait trois lignes, chacune remboursée à son rythme. Chaque ligne dit ce qui est dû
  et porte le geste qui la referme, montant modifiable, parce qu'un remboursement arrive
  partiel aussi souvent qu'entier. Un échéancier donné par le débiteur se pose depuis le
  menu de la ligne ; la ligne dit alors le prochain versement, ou depuis quand il est en
  retard, en mots et en rouge.
  « Remboursé » **écrit le revenu** sur le compte qui a payé : cocher un drapeau laisserait
  le solde calculé et le pointage mentir. La ligne nomme ce compte (« revient sur … »),
  pour que le revenu ne soit pas déclaré une seconde fois à la main. Renoncer au reste est
  l'autre geste, dans le menu de la ligne, et il ne dit pas la même chose.
- **Une créance refermée reste de l'histoire, et se relit dans la liste.** Le filtre
  « Avances » choisit un état (en attente, remboursées, abandonnées) ou les remboursements
  reçus, et la période porte sur la date de chaque ligne : une avance se trouve au jour où
  elle a été payée, un remboursement au jour où l'argent est revenu. Une part refermée dit
  sous le montant qui a remboursé quoi et quand, ou ce qui a été abandonné, en discret :
  ce n'est plus un travail à faire. Un remboursement dit sous son nom ce qu'il rembourse.
- **Ce qui est dû a sa colonne**, à côté du montant, pas la ligne de la note : deux faits
  différents ne partagent pas une place. Elle n'apparaît que si la sélection porte une
  créance vivante, parce qu'une colonne vide sur toutes ses lignes ne dit rien, et elle
  nomme chaque personne qui doit encore. Quand la table se resserre, la colonne cède sa
  place et ce qui est dû passe sous le montant.
- **Un fantôme se coche, et se relit sous son montant.** Un mouvement qui a bien touché le
  compte sans rien dire des flux se marque d'une case, pas d'un bloc dépliable : c'est un
  attribut, il n'y a rien à saisir derrière. La liste le garde, seul endroit où il se lit et
  se corrige, et la mention est collée au montant, qui est ce qu'elle qualifie. Les totaux
  de la sélection ne le comptent plus, pour qu'ils répondent le même nombre que l'Analyse
  sur la même fenêtre ; le nombre de mouvements, lui, reste celui des lignes affichées.

### Engagements et échéances

- **Les dépenses récurrentes se lisent par compte.** Abonnements et financements en cours
  vivent ensemble, une section par compte débité : une mensualité pèse sur un compte autant
  qu'un abonnement, et l'en-tête dit ce que le compte doit couvrir par mois. Dans un compte,
  les abonnements puis les financements, chacun sous son intitulé, qui porte son total
  mensuel et son menu de tri ; le total s'efface quand le compte ne porte qu'une sorte,
  puisque l'en-tête le dit déjà. Le menu des abonnements vit avec les abonnements, celui
  des financements avec les financements, et chacun pilote sa sorte dans tous les comptes,
  comme sur Comptes. Chaque sorte se replie dans son compte, ouverte par défaut ; le
  compte, lui, ne se replie pas. Les trois niveaux (compte, sorte, ligne) se distinguent
  par leur graisse, jamais par leur seule place. Le filet sous le compte est celui qui
  sépare les lignes, comme sous l'en-tête d'un tableau : plus clair, il se lirait comme le
  trait d'un rail. Ce qui paie une ligne est un attribut de la ligne : la carte s'y
  nomme, un prélèvement ne dit rien. Sa prochaine échéance se lit sur le rail, la date
  exacte dans son infobulle. Ce qui est terminé, résilié ou soldé, ferme la page dans un
  repli fermé, chaque ligne avec sa date.
- **Les revenus récurrents se lisent comme les dépenses**, une section par compte crédité,
  sur les mêmes colonnes et le même rail. Sans sorte entre le compte et ses lignes, le
  tri se pose dans l'en-tête du compte, au-dessus des montants, et chaque menu pilote le
  même ordre dans tous les comptes ; le total du compte suit alors son nom, et s'efface
  quand il répète le chiffre de l'écran ou l'unique ligne du compte.
- **La périodicité est une seule question** : « chaque mois », « toutes les 2 semaines »,
  « tous les 3 mois », plutôt qu'une unité et un multiple à combiner de tête. La liste couvre
  les rythmes réels ; un engagement déclaré par le MCP avec un multiple hors liste garde le
  sien dedans, pour qu'une correction ne le réécrive pas en passant.
- **Un engagement se corrige comme il se déclare** : « Modifier », dans le menu de la
  ligne, ouvre un panneau qui reprend les champs de la déclaration, préremplis avec ce
  qu'ils valent. Seuls les champs changés, vidés compris, sont envoyés (`OpenedOn`) : ce qui
  a changé ailleurs depuis l'ouverture est gardé. Le montant et le compte n'y sont pas :
  datés et historisés, ils gardent leur geste propre. Et une correction ne réécrit pas les
  mouvements déjà déclarés, qui disent ce qui s'est passé sur le compte où ça s'est passé :
  le panneau le dit plutôt que de laisser le découvrir après.
- **Changer de compte est un geste daté** : le nouveau compte et le jour où il prend effet,
  aujourd'hui par défaut, parce qu'un prélèvement qui déménage s'apprend souvent avant de
  bouger. Le déménagement annoncé se lit sur la ligne (« passe sur Livret A le 01/09 »), seul
  endroit où il existe avant sa date, et chaque échéance à confirmer dit le compte qu'elle
  touchera : celui de sa date, qui n'est pas toujours celui d'aujourd'hui.
- **Confirmer une échéance n'est pas un oui/non.** Le montant est modifiable sur place,
  parce que la réalité diverge en routine : un salaire bouge avec le nombre de jours ouvrés,
  une prime tombe, un abonnement grimpe. Dès que le montant saisi diffère, une seule question
  apparaît : *est-ce le nouveau montant habituel ?*, parce que c'est la seule chose que l'app
  ne peut pas déduire, et que la réponse tranche entre un mois exceptionnel et un changement
  de prix historisé.
- **Les échéances se confirment dans l'ordre, et celles de la période à venir en avance.**
  Une échéance mensuelle ou annuelle se lit par son mois (« octobre 2026 · attendu le
  05/10/26 »), une hebdomadaire par sa date seule. Seule la plus ancienne d'un engagement
  porte le geste, une plus récente dit ce qu'elle attend. Le geste envoie l'échéance que sa
  ligne montre (`dueOn`, `installmentId`) : réglée entre-temps, elle est refusée, et la
  suivante n'est pas réglée à sa place. Celles qui n'ont pas atteint leur date sont dans un
  repli « À venir », fermé : ce n'est pas du travail à faire mais une possibilité, pour le
  prélèvement ou le salaire qui tombe avant son mois. Dans une carte posée à côté du
  chiffre de l'écran, « À venir » ouvre un panneau plutôt qu'un repli, qui pousserait toute
  la page. La date s'y ouvre d'office, une confirmation en avance étant presque toujours à
  une autre date que celle attendue ; le mouvement compte dans le mois de l'échéance quelle
  que soit sa date. L'accueil et les tuiles ne comptent que ce qui a atteint sa date.
- **Un plan à échéances se déclare par son total**, et l'échéancier qui en découle
  s'**affiche en résumé** (« 3 échéances de 333,33 €, la dernière de 333,34 € ») plutôt que
  d'être demandé, parce que c'est le chiffre qu'on saisit de travers.
- **Chaque échéance est ajustable, date et montant**, sur demande (« Ajuster chaque
  échéance »). Un vrai plan est rarement régulier : un acompte plus gros, un premier mois au
  prorata, une date repoussée d'un week-end, un arrondi que le vendeur a mis sur la deuxième
  ligne. Quelle ligne diffère n'est pas devinable, donc **toutes** sont modifiables dès qu'on
  le demande, et l'écart avec le total dû s'affiche en direct.
- **Un échéancier écrit se révise après coup** (« Réviser l'échéancier », dans un panneau
  parce qu'un plan a autant de lignes qu'il a d'échéances). Le panneau montre le plan entier,
  échéances déjà payées comprises, parce que c'est le plan entier qui repart. Une échéance
  payée porte ce qui est réellement sorti du compte : corriger son montant corrige son
  mouvement, la retirer supprime ce mouvement, et le panneau l'annonce avant l'envoi.
- **Sa progression se lit dans un anneau** portant le pourcentage payé. Pas « 9/24 » : à 24
  échéances le texte ne tient plus dans l'anneau, alors que le compte exact a toute la place
  dans la ligne juste à côté.
- **Une échéance écrite ne se « passe » pas** : elle est due. Elle se confirme, ou le
  financement se clôt. Passer reste réservé aux abonnements (mois offert, service en pause).

### Comptes, pointages et référentiel

- **Le référentiel se corrige dans sa fiche.** Réglages montre les catégories (sous leur
  groupe quand l'ordre est par groupe), les activités et les acteurs en liste + fiche ;
  catégories et acteurs se cherchent, alias compris. Une activité indépendante mène à la
  page de son régime, organisée de la même façon (règles, paramètres, seuils). Renommer ne
  demande rien de plus : ce qui est classé sous une entrée la désigne par identifiant,
  jamais par son nom.
- **Un doublon d'acteur se répare dans sa fiche** : un alias pour qu'un nom cesse de créer
  un doublon, « Fusionner dans… » pour absorber celui qui existe déjà. La ligne montre les
  alias qu'elle porte (« aussi Macdo, McDo »), celui qu'une recherche a trouvé en premier,
  et la fiche annonce que la fusion réécrit des mouvements déjà déclarés : c'est le seul
  geste qui le fait, et la contrepartie de créer un acteur dès qu'un nom saisi ne résout
  pas.
- **Un pointage se corrige comme il se déclare** : « Pointages », dans le menu du compte,
  ouvre l'historique (lu, calculé, écart, soldé ou non), et chaque ligne se corrige ou se
  supprime. Corriger un pointage, c'est le refaire : le panneau le dit, et dit ce que devient
  l'ajustement qui le soldait.
- **Ce qui est à pointer est la carte de l'écran Comptes**, à côté du patrimoine qu'elle
  garde honnête. Un écart ouvert, un compte jamais pointé ou pointé depuis plus de 45 jours y
  a sa ligne, les écarts d'abord, puis du plus ancien au plus récent. Chaque ligne porte son
  geste : « Voir l'écart » ouvre les pointages, où l'écart s'explique ou se solde, « Pointer »
  ouvre le panneau de pointage. Ce sont les panneaux du menu du compte : la carte ajoute un
  chemin, pas un geste.
- **Solder un écart est un dernier recours, et il le dit.** L'entrée n'existe que sur un
  pointage dont l'écart n'est pas soldé ; le panneau dit ce qui manque et dans quel sens
  (« 50,00 € de sorties manquent au 21/08 »), puis que déclarer ce qui manque vaut mieux.
  L'acteur d'attribution se saisit comme dans un mouvement, autocomplété. Une case y demande
  la seule chose que l'application ne peut pas déduire : un écart qui tient lieu de saisies
  oubliées appartient aux analyses, une régularisation qui n'explique rien n'y entre pas.
- **Clore n'est pas un cul-de-sac** : un compte clos garde son menu, s'y corrige et s'y
  réouvre. Une clôture par erreur ne doit pas obliger à recréer un compte, donc à redéclarer
  son historique.
- **Une carte vit dans la ligne du compte qu'elle débite.** La ligne dit combien de cartes il
  porte (« 2 cartes ») et se déplie sur elles, fermée par défaut : on revient sur une page de
  comptes pour les soldes, les cartes se déclarent une fois. Même repli que les masses d'un
  portefeuille, avec son retrait et son filet. Une carte s'ajoute depuis le menu du compte, qui
  la présélectionne, et mène à sa page comme une position mène à la sienne. Un relevé qui attend
  sa validation ouvre la ligne et s'y annonce : c'est un travail à faire, il ne se cache pas
  derrière un repli. Repliée à la main, la ligne le dit (« relevé à valider ») ; dépliée, elle
  laisse la carte le dire.
- **Une carte dit ce qu'elle doit encore au compte.** Sous une carte à débit différé, chaque
  relevé pas encore validé : son total, qui mène au relevé sur la page de la carte, et son état. Un cycle ouvert dit
  jusqu'à quand il court, un cycle arrêté quand son débit est attendu, et « à valider » une fois
  ce jour passé. C'est là que se lit l'argent que le solde ne montre pas encore.
  Suit le calendrier en mots (« arrêté le 25, prélevé en fin de mois »). Le panneau de la carte
  montre sur un exemple ce que le calendrier donne (« acheté aujourd'hui → prélevé le 30/10 ») :
  un calendrier se vérifie mieux sur un cas qu'à la lecture.
- **Valider un relevé, c'est dire le jour du débit, et rien d'autre.** Le total est affiché
  pour être comparé à la banque, jamais saisi : s'il ne colle pas, c'est un achat à corriger.
  Le jour s'ouvre sur le débit attendu. Il ne se fait que sur la page de la carte, là où le total
  se lit à côté des achats qui le font : un relevé validé s'y corrige, ou revient en attente.
- **La page d'une carte dit ce qu'elle a payé.** Une carte différée s'y lit par relevé, le plus
  récent d'abord, chacun replié sur ses achats : ouvert tant qu'il attend son débit, fermé une
  fois validé. Une carte immédiate montre la liste de ses achats. Les dates sont celles des
  achats, et chaque achat s'ouvre depuis sa ligne comme dans les mouvements. Les abonnements
  et les financements en cours qu'elle paie ferment la page : ce sont eux qu'il faut reporter sur
  une carte renouvelée, et le bloc le rappelle quand la carte a expiré ou expire d'ici la fin
  du mois prochain.
- **Sans carte, un mouvement est un prélèvement.** La carte se choisit parmi celles du compte
  choisi, le choix vide nommant le cas ordinaire. Une carte différée renomme la date en date
  d'achat et affiche dessous le prélèvement prévu. Le remboursement d'une avance ne propose pas
  de carte : il revient sur le compte. La liste montre la date du prélèvement, qui est celle du
  solde, avec la date d'achat dessous, et « prévu » tant que le relevé n'est pas validé.
- **Un seul ordre, un contrôle par section.** Les comptes se rangent en trois sections
  (courants, épargne, investissement) plus les clos, mais ce sont les mêmes objets découpés
  par nature : le tri se choisit dans l'en-tête de chacune, et tous les menus affichent et
  pilotent le même ordre. Trier chaque section à part répondrait quatre fois « quel compte
  porte le plus » ; et un menu seul dans une barre de filtres se lit avant les chiffres,
  loin des listes qu'il déplace.

### Placements

- **Un placement se déclare en deux gestes, parce que ce sont deux choses.** Ce qu'on détient
  (un actif, avec la source de son cours) se déclare une fois ; ce qui se passe dessus
  (achat, vente, dividende, frais) se déclare à chaque fois. Le panneau d'opération dit ce
  qu'il ne fait pas, parce que c'est là qu'on se trompe : alimenter le compte ou en sortir de
  l'argent est un virement, à déclarer dans les mouvements.
- **On cherche un actif au moment où on déclare l'opération**, pas dans une course préalable :
  chercher ce qu'on a acheté fait partie du geste d'acheter. Le panneau propose d'abord ce
  qu'on connaît déjà, et le même champ va chercher le reste ; l'actif inconnu est créé par
  l'envoi.
- **On cherche par ce qu'on en sait, jamais par une clé.** Personne ne connaît un ticker
  Yahoo de tête : le champ prend un nom, un fournisseur, un ticker, un ISIN.
- **Une ligne est un fonds, pas une ligne de cotation.** Le même ETF est coté sur cinq places
  qui affichent le même prix à 0,01 % près : faire choisir la place à tout le monde ajoutait
  tout le bruit et aucune précision. « s&p 500 ucits » passe ainsi de sept lignes à trois
  fonds.
- **Mais les cotations se voient, et se choisissent, à la demande.** Un chevron sous le fonds
  (« 4 autres cotations du même fonds ») les déplie **sous un filet, indentées** : c'est ce
  qui dit qu'elles sont le même actif et non quatre résultats de plus. Chacune porte ce qui
  varie entre elles et rien d'autre : son ticker, sa place, sa devise, son cours. Ce qui ne
  varie pas (nom, émetteur, capitalisant ou distribuant, ISIN) reste en tête, une seule fois.
  Celle que l'application a retenue est marquée « retenue ». Le dépliement **déclenche la
  recherche** de ces cotations : les lister pour chaque résultat coûterait un appel par fonds
  à chaque frappe, pour ce que presque personne ne regarde.
- **Ce qui départage se lit séparément** : l'émetteur, capitalisant ou distribuant, et le
  cours. Noyés dans un nom long tronqué, ces trois faits n'existaient pas. Le cours est le
  plus utile des trois, parce que c'est le seul qui se compare au relevé du courtier, et cette
  comparaison est la seule façon d'être sûr que c'est bien la même ligne. L'écran le dit, avec
  la voie sûre en premier (l'ISIN, affiché par la banque).
- **Ce que l'application ne sait pas tenir reste visible et désactivé, avec son motif** :
  disparaître sans un mot se lirait « pas trouvé ».
- **Les positions se lisent par masse, tous comptes confondus.** Actions, fonds, crypto et ce
  qu'aucun marché ne cote ne se lisent pas ensemble : la répartition est la première question
  posée à un portefeuille, et la reconstituer demandait de reconnaître chaque ligne à son nom,
  compte après compte. Le ruban pèse les masses au-dessus de la liste ; chaque masse porte son
  total et se déplie sur ses lignes, ouverte par défaut : le repli est un geste qu'on demande,
  pas un péage. Une ligne nomme son compte dès que plusieurs comptes détiennent des positions.
  Une masse d'une seule ligne n'affiche pas de totaux, qui répéteraient sa ligne, et une masse
  dont aucune ligne n'a de cours affiche un tiret, jamais zéro. Ce que les masses ne disent pas
  d'un compte, sa valeur et ses espèces, se lit dans la rangée « Comptes ». Les actifs suivis se
  regroupent pareil, sans total : rien n'y est détenu.
- **La nature d'un actif hors marché se demande à sa déclaration**, dans une liste déroulante
  comme les autres champs du panneau : elle ne concerne que ce qu'aucune source ne cote, donc
  elle ne pèse pas plus qu'un champ ordinaire. Un actif coté ne la demande pas, sa source la dit.
- **Un placement mène à son détail.** Une ligne de position s'ouvre sur sa propre page : son
  cours en courbe, sa valorisation, ses opérations. Rien n'est un cul-de-sac, et le retour est
  nommé.
- **Suivre n'est pas détenir.** Un actif sans opération est un actif suivi : son cours
  s'affiche dans « Suivis », et le jour où on en achète il devient une position sans rien
  redéclarer. Aucun drapeau n'est nécessaire, l'absence de position suffit.
- **Un cours s'affiche avec son heure.** Le différé de 15 minutes d'Euronext est imposé par la
  licence : la fraîcheur ne se gagne pas, elle se déclare. Un nombre nu serait lu comme
  « maintenant ».
- **Un chiffre affiché dit sa méthode**, et la référence contre laquelle il se mesure en fait
  partie : « dividendes et frais compris, contre 5 000 € d'apports » se vérifie à la main,
  « performance » ne se vérifie pas. Quand une donnée manque pour un calcul, le chiffre devient
  un tiret et dit ce qui manque, au lieu d'un total sous-estimé qui a l'air juste.
- **Un chiffre négatif n'est pas une valeur, c'est une déclaration qui manque.** Des espèces
  négatives sur un compte d'investissement veulent dire qu'un achat est entré sans le virement
  qui l'a financé, ce qui est exactement ce qui arrive quand on saisit un portefeuille déjà
  existant. Le total est alors amputé d'autant, donc **il le dit là où il s'affiche**
  (« 4 795 € d'apports non déclarés : pointe les espèces du compte »), sur le tableau de bord
  comme sur Comptes, et il nomme la sortie : le pointage. Sans ça, le total a l'air de ne pas
  compter les placements alors qu'il les compte. Vaut partout où une somme calculée peut
  passer sous zéro sans que la réalité l'ait fait.
- **Une courbe ne descend pas à zéro faute de savoir.** Quand aucun cours n'est connu avant un
  jour donné, le plus ancien connu est reporté en arrière : une chute à zéro dessinerait un
  krach qui n'a pas eu lieu, ce qui est plus faux qu'une approximation dont la fenêtre est
  nommée. Le chiffre du moment garde la règle inverse et reste non valorisé, parce qu'il est lu
  comme exact.
- **La colonne d'une liste existe sur toutes ses lignes.** La quantité d'une opération est
  vide sur un dividende ou des frais, jamais absente : une colonne qui apparaît ligne par
  ligne n'a pas d'en-tête où accrocher son tri, et décale ce qui la suit.
- **Une opération se corrige et se supprime**, depuis le menu de sa ligne : un montant d'achat
  saisi de travers n'est pas cosmétique, il nourrit le PRU et fausserait la position aussi
  longtemps qu'elle est détenue. Le type et l'actif n'y sont pas : les changer ferait une autre
  opération, donc une suppression et une nouvelle déclaration, ce qui est ce qui s'est passé.
- **Un versement programmé vit ici, pas dans les dépenses récurrentes.** Il porte deux comptes
  et un actif, pas un acteur : sa place est là où l'actif se cherche déjà. Sa ligne dit vers
  quel compte il part et ce qu'il achète, les deux faits qu'aucun montant ne donne, et le
  panneau de correction est le sien (ni acteur, ni catégorie, ni date de fin). Ce qu'il engage
  par mois se lit dans son **propre chiffre**, jamais additionné au coût mensuel engagé : cet
  argent reste celui de la personne, il change de forme.
- **Ce qui se relit rarement se replie, le travail à faire jamais.** Les versements
  programmés se déclarent une fois et poussent vers le bas ce qu'on vient regarder : leur
  section se replie derrière son titre (`FoldSection`, le `<details>` natif des masses),
  s'ouvre fermée, et porte son ordre dans son en-tête comme les abonnements. Rien ne
  mémorise le repli et un rechargement le referme : c'est un geste de lecture, pas un
  réglage. Les échéances à confirmer vivent donc dans la carte « À confirmer », à côté du
  chiffre : une échéance en attente est un travail à faire, et on ne déplie pas pour
  découvrir qu'on en a.
- **Son échéance se confirme là aussi, et elle demande la quantité.** C'est la seule
  confirmation qui n'est pas un oui/non même quand le montant est juste : l'ordre s'exécute à
  un cours intraday, donc rien ne peut déduire les parts, et le bouton reste inerte tant
  qu'elles manquent. Le cas rare (le courtier n'a pas tout investi, un reliquat reste en
  espèces) est dans le menu de la ligne, pas dans le chemin.

### Brancher une IA

- **Deux pas numérotés**, comme au premier lancement : ajouter le serveur, autoriser dans le
  navigateur. Il n'y a pas de secret à livrer : le premier pas donne l'adresse sous la forme
  que prend chaque client, un onglet par client, et le second se joue sur l'écran de
  consentement que le client ouvre lui-même.
- **Le bloc de code s'enroule, il ne défile pas**, et la commande se coupe sur ses propres
  arguments : une commande à moitié copiée coûte plus cher qu'une commande longue.
- **Applications** liste ce qui a reçu l'accès, nom et domaine, avec la date
  d'autorisation et du dernier usage. La révocation est dans le menu de la ligne, derrière
  une confirmation.

### Connexion et consentement

- **Hors de la coquille de l'app** : une carte seule (`Door`), puisqu'on y arrive par un
  lien ou depuis un client, pas depuis la navigation.
- **Créer un compte est un lien sous le formulaire**, pas un onglet du même poids : on se
  connecte à chaque visite, on crée son compte une fois.
- **Ouverte par une autorisation, la connexion nomme l'IA qui attend**, avec son domaine.
  Elle le lit par le point d'entrée « prelogin » de Better Auth, qui ne répond que pour une
  demande qu'il a signée et qui n'a pas expiré : un lien fabriqué ne fait nommer personne.
- **L'abaque ne porte jamais seul un état** (`AbacusGate`) : ce qu'il compte, le formulaire
  le dit aussi (champ en erreur, bouton occupé, message de refus), et il reste caché des
  technologies d'assistance. Un contrôle de la carte le pilote en CSS (`data-gate`), sans
  remonter d'état jusqu'à lui.
- **Le nom d'un client ne s'affiche jamais seul**, toujours avec son domaine : un client à
  document de métadonnées choisit son nom, pas l'hôte de son URL.
- **La destination du retour se voit**, avec un avertissement quand c'est une boucle locale
  ou un schéma d'application : n'importe quel programme de la machine peut écouter là.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

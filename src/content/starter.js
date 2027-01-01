// Starter articles for Blogs, Glossary and Knowledge base. Nothing here is shown until an
// administrator adds it from the Content screen. Health text is general information only:
// have a qualified clinician read it before launch.

const AUTHOR = 'Garbhika Editorial Team'
const photo = (name, folder = 'gallery-3x2') => `/garbhika-home/${folder}/${name}.webp`
const fresh = name => `/garbhika-home/new-photos/landscape-3x2/${name}.webp`
const CARE = '\n\n> This article is general information. It does not replace advice from your doctor or midwife. For urgent symptoms call 112 or go to the nearest hospital.'

const blog = [
  {
    slug: 'planning-meals-in-pregnancy',
    title: 'Planning meals in pregnancy without overthinking it',
    category: 'Nutrition',
    tags: ['food', 'daily routine'],
    cover: photo('service-pregnancy-nutrition'),
    coverAlt: 'A mother-to-be preparing a colourful, nourishing meal',
    summary: 'A calm way to build balanced everyday plates, handle cravings and nausea, and know which questions to take to your doctor.',
    body: `Food advice in pregnancy can feel endless. Most days, a simple plate is enough to work from, and small choices repeated often matter more than any single meal.

## Start with a plate you already cook

Look at what your family normally eats and fill the gaps rather than starting again.

- **Grains or millets** for steady energy: roti, rice, poha, ragi, oats.
- **Protein** at most meals: dal, chana, rajma, paneer, curd, eggs, or well-cooked fish and meat.
- **Vegetables and fruit** in more than one colour across the day.
- **Healthy fats** in small amounts, such as nuts and seeds.

## When nausea or heartburn gets in the way

Smaller meals more often are usually easier than three large ones. Plain foods, such as toast or khichdi, can help on difficult mornings. Sip fluids through the day instead of all at once. If you cannot keep food or water down, contact your doctor promptly.

## Common precautions

Doctors commonly advise avoiding alcohol and tobacco, limiting caffeine, avoiding raw or undercooked eggs, meat and fish, and choosing pasteurised dairy. Ask about your own list, because health conditions change the advice.

## Questions worth asking at your next visit

1. Do I need any supplements, and which ones?
2. Are there foods I should limit because of my test results?
3. What weight change do you expect for me?

If you want help turning this into a week of meals, see [Pregnancy Nutrition](/services/pregnancy-nutrition/).`,
  },
  {
    slug: 'gentle-movement-in-pregnancy',
    title: 'Gentle movement in pregnancy: how to begin',
    category: 'Movement',
    tags: ['yoga', 'exercise'],
    cover: photo('service-pregnancy-yoga'),
    coverAlt: 'A mother-to-be seated cross-legged on a yoga mat',
    summary: 'What to check before you start, how hard it should feel, and the signs that mean you should stop.',
    body: `Many people can stay active during pregnancy, but the right activity depends on your health, your stage and what your body was used to before.

## Check first

Speak with your doctor before starting or continuing exercise, especially if you have bleeding, high blood pressure, a low-lying placenta, a history of preterm birth or any condition you are being monitored for.

## Good places to start

- A comfortable daily walk.
- Prenatal yoga with a teacher trained to work with pregnancy.
- Gentle stretching and breathing practice.
- Pelvic floor exercises, once someone has shown you how.

## How hard should it feel?

You should be able to hold a conversation while moving. Rest when you want to, drink water and avoid getting overheated.

## Positions and activities to be careful with

As pregnancy progresses, teachers usually avoid long periods lying flat on the back, deep twists through the belly, jumping and anything with a risk of falling.

## Stop and seek advice

Stop straight away and contact your doctor if you have pain, bleeding, fluid loss, dizziness, chest pain, breathlessness that does not settle, or notice your baby moving less than usual.

Learn about guided sessions on the [Pregnancy Yoga](/services/pregnancy-yoga/) page.`,
  },
  {
    slug: 'when-worry-takes-over',
    title: 'When worry takes over: looking after your mind in pregnancy',
    category: 'Mental wellbeing',
    tags: ['anxiety', 'support'],
    cover: photo('resource-early-motherhood-anxiety'),
    coverAlt: 'A mother-to-be pausing calmly in a sunlit living room',
    summary: 'How to tell everyday worry from something that needs more support, and what you can do today.',
    body: `Some worry is a normal part of expecting a child. It becomes a problem when it stays for weeks, affects your sleep or appetite, or makes daily life hard.

## Small things that often help

- Say the worry out loud to someone you trust.
- Write it down, then note one thing you can do about it.
- Take a short walk or sit outside for a few minutes.
- Limit late-night searching about symptoms.
- Keep a few questions ready for your next appointment.

## Signs to reach out for support

Talk to a healthcare professional if you feel low, anxious or numb most days for two weeks or more, have panic attacks, cannot sleep even when you have the chance, or stop enjoying things you used to enjoy.

## If you feel unsafe

If you have thoughts of harming yourself or your baby, you deserve help now. Call 112, go to the nearest hospital, or ask someone to stay with you while you do.

## Talking with a professional

Counselling gives you a private space to work through fear, past experiences and family pressure. You do not need to wait until things feel very bad. Read about [Psychological Support](/services/psychological-support/).`,
  },
  {
    slug: 'talking-to-family-about-boundaries',
    title: 'Talking to family about boundaries, kindly and clearly',
    category: 'Family',
    tags: ['relationships', 'support'],
    cover: photo('resource-family-boundaries'),
    coverAlt: 'A mother-to-be talking with an older relative over tea',
    summary: 'Ways to accept care from your family while keeping the choices that are yours to make.',
    body: `Pregnancy brings advice from every side. Much of it comes from love, and some of it can still feel like too much.

## Decide what matters most

Pick two or three things you want to protect, for example rest after lunch, who attends appointments, or visitors in the first weeks after birth.

## Say it simply

Short, warm sentences work better than long explanations.

- "Thank you for caring. I will check this with my doctor."
- "I would love your help with meals this week."
- "We are keeping visits short for now."

## Ask your partner to share the work

Agree in advance who speaks to which relatives. It is easier when the message comes from the person closest to them.

## Give people something to do

Family members often push advice when they want to help and do not know how. A clear job, such as cooking, shopping or keeping you company on a walk, can change the conversation.

If conversations often turn into conflict, or you feel unsafe at home, speak to a professional you trust. Support is available.`,
  },
  {
    slug: 'the-first-weeks-after-birth',
    title: 'The first weeks after birth: what deserves your attention',
    category: 'Postpartum',
    tags: ['recovery', 'newborn'],
    cover: fresh('08-postpartum-recovery'),
    coverAlt: 'A mother holding her newborn in a quiet bedroom',
    summary: 'Recovery, feeding, sleep and feelings, plus the warning signs that should not wait.',
    body: `The weeks after birth are full. Your body is healing while you learn to care for a new person, and it is normal to need a lot of help.

## Make recovery a shared job

Ask others to handle cooking, cleaning and errands. Keep water and simple food within reach where you usually feed the baby.

## Feeding takes practice

Breastfeeding can be uncomfortable or confusing at first. A lactation consultant, nurse or doctor can check the latch and answer questions. However you feed your baby, you can ask for help without apologising.

## Feelings

Tearfulness in the first days is common. If low mood or anxiety is strong, lasts more than two weeks or stops you resting or caring for yourself, contact a healthcare professional.

## Do not wait with these

- Heavy bleeding, or passing large clots.
- Fever, or a wound that is red, hot or leaking.
- Severe headache, vision changes, chest pain or trouble breathing.
- Pain or swelling in one leg.
- A baby who is hard to wake, feeds very poorly or has a fever.
- Thoughts of harming yourself or your baby.

## Keep your follow-up visits

Book your own check as well as your baby's. Bring your questions written down.`,
  },
  {
    slug: 'preparing-before-you-conceive',
    title: 'Thinking about pregnancy? A gentle preparation list',
    category: 'Planning',
    tags: ['preconception'],
    cover: fresh('11-preconception-planning'),
    coverAlt: 'A couple making plans at a kitchen counter',
    summary: 'Health checks, everyday habits and conversations that are useful before trying for a baby.',
    body: `You do not need a perfect routine before trying for a baby. A few checks and conversations can make the start easier.

## Book a preconception visit

Tell your doctor about any long-term condition, past pregnancies, family history and every medicine or supplement you take. Ask about vaccinations, blood tests and folic acid. Do not stop a prescribed medicine without advice.

## Look at daily habits

- Regular meals with a variety of foods.
- Movement you enjoy on most days.
- A steady sleep time.
- No tobacco, and less or no alcohol, for both partners.

## Talk about the practical side

Discuss work, money, who can help at home and how you would like to share tasks. It is easier to talk before there is pressure.

## Be kind about timing

Conception can take time. Your doctor can tell you when it makes sense to ask for further evaluation, which depends on your age and history.

The [Pregnancy Journey](/pregnancy-journey/) page explains what comes next.`,
  },
].map((item, index) => ({ ...item, type: 'blog', author: AUTHOR, body: item.body + CARE, order: index }))

// [term, category, short definition, optional longer note]
const terms = [
  ['Amniotic fluid', 'Pregnancy basics', 'The fluid around the baby in the womb. It cushions the baby and gives room to move.', 'Tell your doctor promptly if you think fluid is leaking.'],
  ['Anaemia', 'Health conditions', 'A low level of haemoglobin or red blood cells, which can cause tiredness and breathlessness. It is checked with a blood test.'],
  ['Antenatal', 'Pregnancy basics', 'Anything that happens before birth, such as antenatal check-ups. It means the same as prenatal.'],
  ['Anomaly scan', 'Scans and tests', 'A detailed ultrasound, usually around 18 to 22 weeks, that looks at how the baby is developing.'],
  ['APGAR score', 'Labour and birth', 'A quick check of a newborn shortly after birth, looking at colour, pulse, reflexes, muscle tone and breathing.'],
  ['Baby blues', 'After birth', 'Tearfulness and mood swings in the first days after birth that usually pass within about two weeks.', 'Feelings that are stronger or last longer deserve a conversation with a healthcare professional.'],
  ['Braxton Hicks contractions', 'Labour and birth', 'Irregular tightenings of the womb that do not build up into labour.', 'If you are unsure whether contractions are labour, call your maternity team.'],
  ['Breech position', 'Labour and birth', 'When the baby is lying bottom or feet first instead of head first.'],
  ['Caesarean section', 'Labour and birth', 'Birth of the baby through an operation on the abdomen and womb. It may be planned or decided during labour.'],
  ['Colostrum', 'Baby and feeding', 'The first milk, thick and often yellowish, produced late in pregnancy and in the first days after birth.'],
  ['Doula', 'Labour and birth', 'A trained companion who offers practical and emotional support around birth. A doula does not replace medical staff.'],
  ['Due date (EDD)', 'Pregnancy basics', 'The estimated date of delivery, about 40 weeks from the first day of the last period. Few babies arrive exactly on it.'],
  ['Embryo', 'Pregnancy basics', 'The name for the developing baby during roughly the first eight weeks after fertilisation.'],
  ['Engagement', 'Labour and birth', 'When the baby’s head moves down into the pelvis before birth.'],
  ['Episiotomy', 'Labour and birth', 'A small cut made between the vagina and anus during some births to widen the opening.'],
  ['Fetus', 'Pregnancy basics', 'The name for the developing baby from about the ninth week after fertilisation until birth.'],
  ['Folic acid', 'Traditions and wellbeing', 'A B vitamin commonly advised before conception and in early pregnancy to lower the risk of certain problems of the brain and spine.', 'Ask your doctor how much you need. Some people need a different amount.'],
  ['Fundal height', 'Scans and tests', 'The distance from the pubic bone to the top of the womb, measured at check-ups to follow growth.'],
  ['Garbh Sanskar', 'Traditions and wellbeing', 'Traditional prenatal practices, such as music, reading, meditation and prayer, meant to create a calm and mindful pregnancy.', 'Read more on the [Garbh Sanskar](/services/garbh-sanskar/) page.'],
  ['Gestational age', 'Pregnancy basics', 'How far along a pregnancy is, usually counted in weeks from the first day of the last period.'],
  ['Gestational diabetes', 'Health conditions', 'High blood sugar first found during pregnancy. It is managed with your care team and often settles after birth.'],
  ['Glucose tolerance test', 'Scans and tests', 'A blood test taken before and after a sweet drink to check for diabetes, often between 24 and 28 weeks.'],
  ['Haemoglobin', 'Scans and tests', 'The part of red blood cells that carries oxygen. It is checked for anaemia.'],
  ['Induction of labour', 'Labour and birth', 'Starting labour with medical methods instead of waiting for it to begin on its own.'],
  ['Kick counting', 'Scans and tests', 'Paying attention to your baby’s movements so you notice changes.', 'If your baby is moving less than usual, contact your maternity team straight away. Do not wait until the next day.'],
  ['Lactation', 'Baby and feeding', 'The production of breast milk.'],
  ['Latch', 'Baby and feeding', 'The way a baby takes the breast into the mouth to feed. A good latch is usually more comfortable.'],
  ['Let-down reflex', 'Baby and feeding', 'The release of milk from the breast when a baby feeds, or sometimes when you hear a baby cry.'],
  ['Linea nigra', 'Pregnancy basics', 'A darker line that can appear down the middle of the belly in pregnancy and usually fades afterwards.'],
  ['LMP', 'Pregnancy basics', 'Last menstrual period. The first day of it is often used to estimate the due date.'],
  ['Lochia', 'After birth', 'Bleeding and discharge from the womb after birth, which can continue for several weeks.', 'Very heavy bleeding, large clots or a bad smell need prompt medical advice.'],
  ['Meconium', 'Baby and feeding', 'A baby’s first stool, dark and sticky. If it appears in the waters during labour, the care team should know.'],
  ['Midwife', 'Labour and birth', 'A trained professional who cares for women through pregnancy, birth and the weeks after.'],
  ['Morning sickness', 'Pregnancy basics', 'Nausea and vomiting in pregnancy. Despite the name it can happen at any time of day.'],
  ['Mucus plug', 'Labour and birth', 'Thick mucus that seals the cervix during pregnancy and may come away before labour.'],
  ['Neonatal', 'Baby and feeding', 'Relating to a baby in the first 28 days of life.'],
  ['Nuchal translucency scan', 'Scans and tests', 'An ultrasound around 11 to 14 weeks that measures fluid at the back of the baby’s neck as part of screening.'],
  ['Obstetrician', 'Labour and birth', 'A doctor who specialises in pregnancy and childbirth.'],
  ['Oedema', 'Health conditions', 'Swelling caused by fluid, often in the feet and ankles.', 'Sudden swelling of the face or hands, especially with headache or vision changes, needs urgent assessment.'],
  ['Pelvic floor', 'After birth', 'The muscles that support the bladder, womb and bowel. Exercises can help them during and after pregnancy.'],
  ['Placenta', 'Pregnancy basics', 'The organ that develops in the womb and passes oxygen and nutrients to the baby through the umbilical cord.'],
  ['Postpartum depression', 'After birth', 'Depression after having a baby that is more intense and longer lasting than the baby blues. It can be treated.', 'Ask for help early. If you have thoughts of harming yourself or your baby, call 112 or go to hospital now.'],
  ['Postpartum', 'After birth', 'The period after birth, also called postnatal.'],
  ['Pre-eclampsia', 'Health conditions', 'A serious condition, usually after 20 weeks, involving high blood pressure and often protein in the urine.', 'Severe headache, vision changes, pain under the ribs or sudden swelling need urgent care.'],
  ['Preterm birth', 'Labour and birth', 'A birth before 37 completed weeks of pregnancy.'],
  ['Quickening', 'Pregnancy basics', 'The first movements of the baby that you can feel, often between 16 and 24 weeks.'],
  ['Rh factor', 'Scans and tests', 'A protein on red blood cells. If you are Rh negative, your doctor may advise an injection to protect this or a later pregnancy.'],
  ['Skin-to-skin contact', 'Baby and feeding', 'Holding your undressed baby against your bare chest, which helps with warmth, calm and feeding.'],
  ['Trimester', 'Pregnancy basics', 'One of the three stages of pregnancy, each about three months long.'],
  ['Ultrasound', 'Scans and tests', 'A scan that uses sound waves to make pictures of the baby and the womb.'],
  ['Umbilical cord', 'Pregnancy basics', 'The cord that links the baby to the placenta.'],
  ['Vernix', 'Baby and feeding', 'The creamy white coating on a baby’s skin at birth.'],
].map(([title, category, summary, note = ''], order) => ({
  type: 'glossary', title, category, summary, body: note, order,
  slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
}))

const help = [
  ['create-your-account', 'Getting started', 'Create your Garbhika account', 'Sign up and confirm your email address with a code.', `## Sign up

1. Open [Sign up](/signup) and enter your name, email address and a password.
2. Check your email for a six-digit code.
3. Enter the code to confirm your address, then continue.

## If the code does not arrive

Check your spam folder and confirm that the email address is spelled correctly. You can ask for a new code from the same screen. If it still does not arrive, [contact us](/contact-us/).`],
  ['set-up-your-profile', 'Getting started', 'Set up your journey profile', 'Tell Garbhika your stage and preferences, and choose what you share.', `## Where to find it

Sign in, open your dashboard and choose **Profile**.

## What you can add

- Your journey stage: trying to conceive, pregnant or postpartum.
- A due date or last period date, or your baby’s date of birth.
- Your preferred language and interests.
- Optional medical details.

## You decide what is shared

There is a switch for sharing your medical summary and shared journal with your booked experts. You can turn it off again at any time.`],
  ['choose-a-service-and-expert', 'Getting started', 'Choose a service and an expert', 'Find the kind of support you need and read expert profiles.', `## Start with your question

Browse [Services](/services/) to see what each one covers. If you are unsure, Pregnancy Guidance is a good starting point.

## Read about experts

The [Experts](/experts/) page shows the experts who are currently listed, with the information available about their services and qualifications.`],
  ['book-a-consultation', 'Booking sessions', 'Book a consultation', 'Pick an expert and a time, review the details, then confirm.', `## Steps

1. Open [Book a consultation](/book-consultation/) while signed in.
2. Choose the expert and service.
3. Pick a date and an available time, or send a time request if that expert works that way.
4. Read the booking summary and confirm.

## Time requests

A request is not a confirmed session. The expert can accept it or suggest other times. A request that is not answered within 24 hours expires.`],
  ['choose-a-suggested-time', 'Booking sessions', 'When an expert suggests new times', 'How to pick one of the proposed times.', `If your expert cannot make the time you asked for, they can propose other times.

1. Open your dashboard and go to **Sessions**.
2. Find the session that shows proposed times.
3. Choose the one that suits you and confirm.

If none of them work, you can cancel the request and make a new one.`],
  ['reschedule-or-cancel', 'Booking sessions', 'Reschedule or cancel a session', 'Where the buttons are and what to read before you confirm.', `## Reschedule

A confirmed session can be rescheduled once, at least 12 hours before it starts. Open **Sessions**, choose the session and select the reschedule option.

## Cancel

Open the session and choose to cancel. Read the note shown on the screen before you confirm, then add your reason.

If you cannot do what you need, [contact us](/contact-us/) before the session time.`],
  ['join-your-session', 'Booking sessions', 'Join your online session', 'Where to find your meeting link.', `## Your link

Your session appears in your dashboard with a **Join session** button, which opens 10 minutes before the start. If it shows **Join Google Meet** instead, Garbhika also emails you that link.

## Before you join

- Use a quiet, private place.
- Check your camera, microphone and internet connection.
- Have your questions ready.

Online sessions are not for emergencies. Call 112 or go to the nearest hospital.`],
  ['care-plan-and-check-ins', 'Your dashboard', 'Care plan and daily check-ins', 'Follow tasks from your expert and keep a private journal.', `## Care plan

Tasks that your expert adds appear under **Care plan**. Tick each one when you have done it.

## Daily check-in

Under **Journal** you can record how you feel, any symptoms and a note. An entry is shared with your booked experts only if you choose to share it and profile sharing is on.

## Warning symptoms

If you select a warning symptom the page asks you to contact your treating doctor promptly. Garbhika does not diagnose.`],
  ['messages', 'Your dashboard', 'Send and read messages', 'Use messages for non-urgent questions.', `Open **Messages** in your dashboard and choose a conversation.

Messages are for non-urgent questions, and replies are not immediate. For anything urgent, contact your treating clinician or call 112.`],
  ['apply-as-an-expert', 'For experts', 'Apply to join as an expert', 'How to send your application.', `## Steps

1. Open [Become an expert](/join-as-expert) and enter your account details.
2. Confirm your email address with the code you receive.
3. Add your professional details and choose the services you are qualified to provide.
4. Upload the documents that are asked for (PDF, JPG or PNG, up to 10 MB each).
5. Submit your application.

Your application is reviewed before your profile is listed. You may be asked for more information, and you can follow the status from your dashboard.`],
  ['after-verification', 'For experts', 'After your profile is verified', 'What changes once you are approved.', `When your application is approved, your dashboard shows your working pages, such as requests, bookings, calendar and clients.

Your account details, photo and verification information are together on one **Profile** page. Set your services and available times so mothers can book you.`],
  ['reset-your-password', 'Account and privacy', 'Change or reset your password', 'For signed-in changes and forgotten passwords.', `## Forgotten password

Open [Forgot password](/forgot-password), enter your email address and follow the reset link in the email. An expired link can be requested again.

## While signed in

Open **Account & security** in your dashboard. Verified experts find the same settings on the **Profile** page.`],
  ['who-can-see-health-information', 'Account and privacy', 'Who can see your health information', 'How sharing works and how to turn it off.', `Your medical details and journal are yours. An expert can see them only when you have a booking with them and you have turned sharing on. Administrators cannot read your medical details or journal.

You can turn sharing off in **Profile** at any time. See the [Privacy Policy](/privacy-policy) for more.`],
  ['delete-your-account', 'Account and privacy', 'Delete your account', 'How to schedule deletion, and how to change your mind.', `Open **Profile** in your dashboard and find the account deletion request. Type DELETE to confirm.

Deletion is scheduled for 30 days later, and you can cancel it during that time. Some clinical and financial records may need to be kept because of legal obligations.`],
].map(([slug, category, title, summary, body], order) => ({ type: 'kb', slug, category, title, summary, body, order }))

export const STARTER_CONTENT = [...blog, ...terms, ...help]

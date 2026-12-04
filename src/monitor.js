import dns from "node:dns"
dns.setDefaultResultOrder("ipv4first")

import { chromium } from "playwright"

import {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID,
  TELEGRAM_UPDATE_CHAT_TITLE,
  OUTAGE_ICON,
  TITLE_TEXT_START,
  REGION,
  CITY,
  STREET,
  HOUSE,
  TARGET,
  ADDRESS,
  SHUTDOWNS_PAGE,
  RETRIES_MAX_COUNT,
  RETRIES_TIMEOUT,
} from "./constants.js"

import {
  capitalize,
  checkIsNight,
  deleteLastMessage,
  getCurrentTime,
  loadLastMessage,
  saveLastMessage,
} from "./helpers.js"

let getInfoRetries = 0
let sendNotificationRetries = 0

async function getInfo() {
  console.log("🌀 Getting info...")

  const browser = await chromium.launch({ headless: true })

  try {
    const browserPage = await browser.newPage()
    await browserPage.goto(SHUTDOWNS_PAGE, {
      waitUntil: "load",
    })

    const csrfTokenTag = await browserPage.waitForSelector(
      'meta[name="csrf-token"]',
      { state: "attached" }
    )
    const csrfToken = await csrfTokenTag.getAttribute("content")

    const info = await browserPage.evaluate(
      async ({ REGION, CITY, STREET, csrfToken }) => {
        const formData = new URLSearchParams()
        formData.append("method", "getHomeNum")

        if (REGION !== "k") {
          formData.append("data[0][name]", "city")
          formData.append("data[0][value]", CITY)
        }

        formData.append("data[1][name]", "street")
        formData.append("data[1][value]", STREET)
        formData.append("data[2][name]", "updateFact")
        formData.append("data[2][value]", new Date().toLocaleString("uk-UA"))

        const response = await fetch("/ua/ajax", {
          method: "POST",
          headers: {
            "x-requested-with": "XMLHttpRequest",
            "x-csrf-token": csrfToken,
          },
          body: formData,
        })
        return await response.json()
      },
      { REGION, CITY, STREET, csrfToken }
    )

    if (!info?.data) throw Error("power outage info missed")

    console.log("✅ Getting info finished.")
    return info
  } catch (error) {
    console.error(`❌ Getting info failed: ${error.message}.`)
  } finally {
    await browser.close()
  }

  if (getInfoRetries < RETRIES_MAX_COUNT) {
    console.log("🌀 Try getting info again...")
    await new Promise((resolve) => setTimeout(resolve, RETRIES_TIMEOUT))
    getInfoRetries++
    return await getInfo()
  }

  throw Error(`❌ Getting info failed after ${RETRIES_MAX_COUNT} retries.`)
}

function checkIsOutage(info) {
  console.log("🌀 Checking power outage...")

  const house = info.data[HOUSE]
  if (!house) {
    console.log("📋 Available houses:", Object.keys(info.data || {}).join(", "))
    throw Error(`❌ House ${HOUSE} not found.`)
  }

  console.log("🏠 DTEK raw status:", JSON.stringify(house))

  const { sub_type, start_date, end_date, type } = house
  const isOutageDetected =
    Boolean(sub_type) || Boolean(start_date) || Boolean(end_date) || Boolean(type)

  isOutageDetected
    ? console.log("🚨 Power outage detected!")
    : console.log("⚡️ No power outage!")

  return isOutageDetected
}

function checkIsScheduled(info) {
  console.log("🌀 Checking whether power outage scheduled...")

  const { sub_type = "", type = "" } = info?.data?.[HOUSE] || {}
  const fullText = `${type} ${sub_type}`.toLowerCase()

  // Вважаємо плановим лише якщо прямо вказано "графік"
  const isScheduled = fullText.includes("графік")

  isScheduled
    ? console.log("🗓️ Power outage scheduled (ignored)!")
    : console.log("⚠️ Unscheduled power outage confirmed!")

  return isScheduled
}

function generateOutageText(info) {
  const { sub_type, start_date, end_date } = info?.data?.[HOUSE] || {}

  const reason = capitalize(sub_type || "Аварійне / позапланове відключення")
  const begin = start_date ? start_date.split(" ")[0] : "—"
  const end = end_date ? end_date.split(" ")[0] : "—"

  return [
    `🪫 <code>${begin} — ${end}</code>`,
    "",
    `⚠️ <i>${reason}.</i>`,
  ].join("\n")
}

function generateMessage(info, isOutage) {
  console.log("🌀 Generating message...")

  const { updateTimestamp } = info || {}
  const update = updateTimestamp?.split(" ").reverse().join(" ")

  const title = isOutage
    ? "⚡️ <b>Зафіксовано позапланове відключення:</b>"
    : "⚡️ <b>Позапланове відключення завершено</b>"
  const outageText = isOutage ? generateOutageText(info) : undefined

  const timeOnly = getCurrentTime().split(" ")[1]

  const text = [
    title,
    TARGET ? `📍 ${ADDRESS}` : undefined,
    outageText,
    "",
    `<i>Оновлено ${timeOnly}</i>`,
  ]
    .filter((line) => line !== undefined)
    .join("\n")

  return { text, outageText }
}

async function updateChatTitle(isOutage) {
  if (!TELEGRAM_UPDATE_CHAT_TITLE || TARGET) return

  const token = TELEGRAM_BOT_TOKEN?.trim()
  const chatId = TELEGRAM_CHAT_ID?.trim()

  try {
    const getChatUrl = ["https://", "api.telegram.org/bot", token, "/getChat?chat_id=", chatId].join("")
    const chat = await fetch(getChatUrl)
    const { result } = await chat.json()
    if (!result?.title) return

    const title = result.title.replace(`${OUTAGE_ICON} `, "")
    const newTitle = isOutage
      ? title.replace(TITLE_TEXT_START, `${OUTAGE_ICON} `)
      : title

    if (newTitle === result.title) return

    const setTitleUrl = ["https://", "api.telegram.org/bot", token, "/setChatTitle"].join("")
    await fetch(setTitleUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, title: newTitle }),
    })
  } catch (error) {
    console.error(`❌ Updating chat title failed: ${error.message}.`)
  }
}

async function sendNotification({ text, outageText }) {
  const token = TELEGRAM_BOT_TOKEN?.trim()
  const chatId = TELEGRAM_CHAT_ID?.trim()

  if (!token) throw Error("❌ Missing telegram bot token.")
  if (!chatId) throw Error("❌ Missing telegram chat id.")

  console.log("🌀 Sending notification...")

  const lastMessage = loadLastMessage() || {}
  const isManualRun = process.env.GITHUB_EVENT_NAME === "workflow_dispatch"
  const isOutageChanged = lastMessage.outageText !== outageText || isManualRun
  const isEdit = Boolean(lastMessage.message_id) && !isOutageChanged
  const isReply = Boolean(lastMessage.message_id) && isOutageChanged

  try {
    const method = isEdit ? "editMessageText" : "sendMessage"
    const apiUrl = ["https://", "api.telegram.org/bot", token, "/", method].join("")

    const response = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_notification: checkIsNight(),
        message_id: isEdit ? lastMessage.message_id : undefined,
        reply_parameters: isReply
          ? {
              message_id: lastMessage.message_id,
              allow_sending_without_reply: true,
            }
          : undefined,
      }),
    })

    const data = await response.json()

    if (data.description?.includes("not modified")) {
      console.log("🟡 Notification not changed.")
      return
    }
    if (!data.ok) throw Error(data.description)

    saveLastMessage({ ...data.result, outageText })

    console.log("🟢 Notification sent.")
    return
  } catch (error) {
    console.error(`❌ Sending notification failed: ${error.message}.`, error.cause || "")

    const isMessageLost =
      /message to edit not found|message can't be edited/i.test(error.message)
    if (isMessageLost) deleteLastMessage()
  }

  if (sendNotificationRetries < RETRIES_MAX_COUNT) {
    console.log("🌀 Try sending notification again...")
    await new Promise((resolve) => setTimeout(resolve, RETRIES_TIMEOUT))
    sendNotificationRetries++
    return await sendNotification({ text, outageText })
  }

  throw Error(
    `❌ Sending notification failed after ${RETRIES_MAX_COUNT} retries.`
  )
}

async function run() {
  const info = await getInfo()
  const isOutage = checkIsOutage(info) && !checkIsScheduled(info)

  await updateChatTitle(isOutage)

  if (isOutage || loadLastMessage()?.outageText) {
    const message = generateMessage(info, isOutage)
    await sendNotification(message)
  }
}

run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})

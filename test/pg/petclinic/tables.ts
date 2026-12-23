import { column, t, table } from "../../../src/index.ts"

export const Vet = table({
  name: "vet",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    firstName: column(t.text, "first_name"),
    lastName: column(t.text, "last_name"),
  },
})

export const Specialty = table({
  name: "specialty",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
  },
})

export const VetSpecialty = table({
  name: "vet_specialty",
  columns: {
    vetId: column(t.int, "vet_id"),
    specialtyId: column(t.int, "specialty_id"),
  },
})

export const Type = table({
  name: "type",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
  },
})

export const Owner = table({
  name: "owner",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    firstName: column(t.text, "first_name"),
    lastName: column(t.text, "last_name"),
    address: column(t.text),
    city: column(t.text),
    telephone: column(t.text),
  },
})

export const Pet = table({
  name: "pet",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
    birthDate: column(t.date, "birth_date").nullable(),
    typeId: column(t.int, "type_id"),
    ownerId: column(t.int, "owner_id"),
  },
})

export const Visit = table({
  name: "visit",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    petId: column(t.int, "pet_id"),
    vetId: column(t.int, "vet_id"),
    visitDate: column(t.date, "visit_date").nullable(),
    description: column(t.text).nullable(),
  },
})
